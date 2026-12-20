import type { DB } from './db.ts';
import { tx, nowIso } from './db.ts';
import { uid } from './security.ts';
import { createUser, type Role } from './auth.ts';
import { TenantScope } from './tenant.ts';
import { createBooking, setStatus, availability, localNow } from './booking.ts';
import { minToTime } from './availability.ts';
import { addLocations, intakeSet, releaseSet, prepareSet, addMonths } from './storage.ts';

// Wszystkie dane demonstracyjne są fikcyjne.
const FIRST = ['Marek', 'Anna', 'Tomasz', 'Ewa', 'Piotr', 'Krzysztof', 'Magdalena', 'Łukasz', 'Jan', 'Karolina', 'Robert', 'Barbara', 'Paweł', 'Agnieszka', 'Michał', 'Katarzyna', 'Grzegorz', 'Joanna', 'Adam', 'Monika', 'Dariusz', 'Beata', 'Rafał', 'Natalia', 'Sebastian', 'Aleksandra', 'Wojciech', 'Justyna', 'Kamil', 'Patrycja'];
const LAST = ['Nowak', 'Kowalski', 'Wiśniewski', 'Wójcik', 'Kamiński', 'Lewandowski', 'Zieliński', 'Szymański', 'Dąbrowski', 'Kozłowski', 'Mazur', 'Krawczyk', 'Piotrowski', 'Grabowski', 'Pawlak', 'Michalski', 'Król', 'Wieczorek', 'Jabłoński', 'Wróbel', 'Nowakowski', 'Majewski', 'Olszewski', 'Stępień', 'Malinowski', 'Jaworski', 'Adamczyk', 'Dudek', 'Nowicki', 'Pająk'];
const CARS: [string, string, string][] = [['Skoda', 'Octavia', 'car'], ['Toyota', 'Corolla', 'car'], ['VW', 'Golf', 'car'], ['Opel', 'Astra', 'car'], ['Ford', 'Focus', 'car'], ['Kia', 'Sportage', 'suv'], ['Hyundai', 'Tucson', 'suv'], ['Toyota', 'RAV4', 'suv'], ['Dacia', 'Duster', 'suv'], ['VW', 'Transporter', 'van'], ['Renault', 'Master', 'van'], ['Tesla', 'Model 3', 'ev'], ['Kia', 'EV6', 'ev'], ['BMW', 'Seria 3', 'car'], ['Audi', 'A4', 'car'], ['Fiat', 'Ducato', 'van']];
const SOURCES = ['google', 'facebook', 'instagram', 'polecenie', 'strona', 'telefon', 'powracający'];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

const STEEL: Record<number, number> = { 12: 120, 13: 130, 14: 140, 15: 157, 16: 157, 17: 190, 18: 221, 19: 250, 20: 270, 21: 290, 22: 310, 23: 330, 24: 350 };
const ALLOY: Record<number, number> = { 12: 150, 13: 160, 14: 175, 15: 193, 16: 193, 17: 220, 18: 240, 19: 260, 20: 290, 21: 310, 22: 330, 23: 360, 24: 390 };

export interface TenantDef { slug: string; name: string; city: string; address: string; phone: string; theme: object; stations: number; hours: [number, number, number, number | null, number | null][]; priceFactorPct: number }

export function insertTenant(db: DB, d: TenantDef, status: 'demo' | 'trial' | 'active', plan: string) {
  const id = uid();
  db.prepare(`INSERT INTO tenants (id, slug, name, city, address, phone, theme_json, status, plan, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, d.slug, d.name, d.city, d.address, d.phone, JSON.stringify(d.theme), status, plan, nowIso());
  for (let i = 1; i <= d.stations; i++) db.prepare(`INSERT INTO stations (id, tenant_id, name, sort) VALUES (?,?,?,?)`).run(uid(), id, 'Stanowisko ' + i, i);
  for (const [dow, o, c, bs, be] of d.hours) db.prepare(`INSERT INTO opening_hours VALUES (?,?,?,?,?,?)`).run(id, dow, o, c, bs, be);
  const svc = db.prepare(`INSERT INTO services (id, tenant_id, code, name, pricing, flat_price_gr, per_wheel_price_gr, base_minutes, per_wheel_minutes, storage_pickup, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const f = (zl: number) => Math.round(zl * d.priceFactorPct) ; // zł * pct = grosze (pct/100*100)
  const S: [string, string, string, number, number, number, number, number][] = [
    ['tire_change', 'Wymiana opon', 'rim', 0, 0, 13, 8, 0],
    ['wheel_change', 'Wymiana kompletnych kół', 'per_wheel', 0, f(20), 10, 5, 0],
    ['balancing', 'Wyważanie kół', 'per_wheel', 0, f(15), 5, 5, 0],
    ['puncture', 'Naprawa przebitej opony', 'flat', f(50), 0, 30, 0, 0],
    ['rim_fix', 'Prostowanie felg', 'per_wheel', 0, f(80), 15, 20, 0],
    ['valves', 'Wymiana wentyli', 'per_wheel', 0, f(10), 5, 5, 0],
    ['tpms', 'Obsługa czujników TPMS', 'per_wheel', 0, f(40), 10, 8, 0],
    ['storage', 'Przechowywanie opon (sezon)', 'flat', f(100), 0, 15, 0, 0],
    ['storage_pickup', 'Odbiór opon z przechowalni + wymiana', 'rim', 0, 0, 13, 8, 1],
    ['new_tires', 'Zakup i montaż nowych opon', 'rim', 0, 0, 20, 8, 0],
    ['mobile', 'Mobilna wulkanizacja', 'flat', f(150), 0, 60, 0, 0],
  ];
  S.forEach((s, i) => svc.run(uid(), id, s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], i));
  const rp = db.prepare(`INSERT INTO rim_prices VALUES (?,?,?,?,?)`);
  for (const code of ['tire_change', 'storage_pickup', 'new_tires']) {
    const extra = code === 'new_tires' ? 40 : 0;
    for (const [size, zl] of Object.entries(STEEL)) rp.run(id, code, 'steel', +size, f(zl + extra));
    for (const [size, zl] of Object.entries(ALLOY)) rp.run(id, code, 'alloy', +size, f(zl + extra));
  }
  const vt = db.prepare(`INSERT INTO vehicle_types VALUES (?,?,?,?,?,?)`);
  ([['car', 'Samochód osobowy', 100, 0], ['suv', 'SUV', 120, 10], ['van', 'Samochód dostawczy', 130, 15], ['ev', 'Samochód elektryczny', 115, 10], ['truck', 'Samochód ciężarowy', 250, 45], ['moto', 'Motocykl', 80, 0]] as const)
    .forEach((v, i) => vt.run(id, v[0], v[1], v[2], v[3], i));
  const su = db.prepare(`INSERT INTO surcharges VALUES (?,?,?,?,?,?,?)`);
  su.run(id, 'runflat', 'Opony Run Flat', f(15), 1, 5, 'option');
  su.run(id, 'tpms', 'Czujniki TPMS', f(10), 1, 3, 'option');
  su.run(id, 'lowprofile', 'Opony niskoprofilowe', f(10), 1, 3, 'option');
  su.run(id, 'valves', 'Nowe wentyle', f(8), 1, 2, 'extra');
  su.run(id, 'wash', 'Mycie kół', f(10), 1, 3, 'extra');
  su.run(id, 'bags', 'Worki na opony', f(10), 0, 0, 'extra');
  db.prepare(`INSERT INTO discounts (id, tenant_id, code, kind, value, valid_from, valid_to) VALUES (?,?,?,?,?,?,?)`).run(uid(), id, 'ZIMA10', 'pct', 10, '2026-10-01', '2027-03-31');
  db.prepare(`INSERT INTO discounts (id, tenant_id, code, kind, value, valid_from, valid_to) VALUES (?,?,?,?,?,?,?)`).run(uid(), id, 'STALY20', 'amount', 2000, null, null);
  return id;
}

function ymd(d: Date) { return d.toISOString().slice(0, 10); }
function addDays(date: string, n: number) { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return ymd(d); }

function fillBookings(db: DB, scope: TenantScope, r: () => number, o: { customers: number; vehicles: number; past: number; future: number; today: string }) {
  const people: { name: string; phone: string; plates: [string, string, string, string][] }[] = [];
  const usedPhones = new Set<string>(), usedPlates = new Set<string>();
  const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
  for (let i = 0; i < o.customers; i++) {
    let phone: string; do { phone = pick(['5', '6', '7']) + String(Math.floor(r() * 1e8)).padStart(8, '0'); } while (usedPhones.has(phone));
    usedPhones.add(phone);
    people.push({ name: pick(FIRST) + ' ' + pick(LAST), phone, plates: [] });
  }
  for (let i = 0; i < o.vehicles; i++) {
    const p = i < o.customers ? people[i] : pick(people);
    let plate: string; do { plate = pick(['SJZ', 'SJZ', 'SWD', 'SRB', 'SPS', 'SZO']) + ' ' + Math.floor(1000 + r() * 89999).toString().toUpperCase(); } while (usedPlates.has(plate));
    usedPlates.add(plate);
    const car = pick(CARS);
    p.plates.push([plate, car[0], car[1], car[2]]);
  }
  tx(db, () => {
    for (const p of people) {
      const cid = scope.upsertCustomer({ id: uid(), name: p.name, phone: p.phone, email: '', marketing_consent: r() < 0.4 ? 1 : 0, source: pick(SOURCES) });
      for (const v of p.plates) scope.upsertVehicle({ id: uid(), customer_id: cid, plate: v[0], make: v[1], model: v[2], type: v[3] });
    }
  });
  const book = (date: string, past: boolean) => {
    const p = pick(people), v = pick(p.plates);
    const service = r() < 0.55 ? 'tire_change' : pick(['wheel_change', 'balancing', 'puncture', 'storage_pickup', 'valves', 'tpms', 'new_tires']);
    const q = { service, vehicle: v[3], rim: (r() < 0.6 ? 'alloy' : 'steel') as 'alloy' | 'steel', rimSize: pick([15, 16, 16, 17, 17, 18, 19]), wheels: 4, options: r() < 0.1 ? ['runflat'] : [], extras: r() < 0.2 ? ['valves'] : [] };
    const now = new Date(Date.parse(addDays(date, -3) + 'T06:00:00Z'));
    const { starts } = availability(scope, { date, quote: q, now });
    if (!starts.length) return false;
    const s = pick(starts);
    const b = createBooking(db, scope, { date, time: minToTime(s.start_min), quote: q, now, customer: { name: p.name, phone: p.phone, plate: v[0], make: v[1], model: v[2], acceptTerms: true, marketingConsent: r() < 0.4, source: pick(SOURCES) } });
    const x = r();
    const st = past ? (x < 0.9 ? 'done' : x < 0.95 ? 'no_show' : 'cancelled') : (x < 0.6 ? 'confirmed' : x < 0.85 ? 'new' : 'pending');
    if (st !== 'new') setStatus(db, scope, 'seed', b.id, st);
    return true;
  };
  let made = 0, guard = 0;
  while (made < o.past && guard++ < o.past * 20) { if (book(addDays(o.today, -1 - Math.floor(r() * 360)), true)) made++; }
  made = 0; guard = 0;
  while (made < o.future && guard++ < o.future * 20) { if (book(addDays(o.today, 1 + Math.floor(r() * 10)), false)) made++; }
}

export function seedDemo(db: DB, opts: { password: string; today?: string }) {
  const today = opts.today ?? localNow().date;
  const exists = db.prepare(`SELECT 1 FROM tenants WHERE slug = 'apex-opony'`).get();
  if (exists) throw new Error('Dane demo już istnieją');
  const r = rng(20261220);
  const apexId = tx(db, () => insertTenant(db, {
    slug: 'apex-opony', name: 'APEX OPONY', city: 'Jastrzębie-Zdrój', address: 'ul. Przykładowa 12, 44-335 Jastrzębie-Zdrój', phone: '32 000 00 00',
    theme: { accent: '#FF5B1F', mode: 'dark' }, stations: 3, priceFactorPct: 100,
    hours: [[1, 480, 1020, 720, 750], [2, 480, 1020, 720, 750], [3, 480, 1020, 720, 750], [4, 480, 1020, 720, 750], [5, 480, 1020, 720, 750], [6, 480, 780, null, null]],
  }, 'demo', 'PREMIUM'));
  const secondId = tx(db, () => insertTenant(db, {
    slug: 'oponex-rybnik', name: 'OPONEX Rybnik', city: 'Rybnik', address: 'ul. Fikcyjna 5, 44-200 Rybnik', phone: '32 111 11 11',
    theme: { accent: '#2F7DF6', mode: 'light' }, stations: 2, priceFactorPct: 110,
    hours: [[1, 540, 1080, null, null], [2, 540, 1080, null, null], [3, 540, 1080, null, null], [4, 540, 1080, null, null], [5, 540, 1080, null, null]],
  }, 'trial', 'PRO'));
  const staff: [string | null, string, string, Role][] = [
    [null, 'admin@platforma.demo', 'Administrator platformy', 'superadmin'],
    [apexId, 'wlasciciel@apex.demo', 'Właściciel APEX', 'owner'],
    [apexId, 'kierownik@apex.demo', 'Kierownik zmiany', 'manager'],
    [apexId, 'recepcja@apex.demo', 'Recepcja', 'reception'],
    [apexId, 'mechanik1@apex.demo', 'Mechanik Adam', 'mechanic'],
    [apexId, 'mechanik2@apex.demo', 'Mechanik Kamil', 'mechanic'],
    [apexId, 'magazyn@apex.demo', 'Magazynier', 'storekeeper'],
    [secondId, 'wlasciciel@oponex.demo', 'Właściciel OPONEX', 'owner'],
  ];
  for (const [t, email, name, role] of staff) createUser(db, { tenant_id: t, email, name, role, password: opts.password });
  fillBookings(db, TenantScope.byId(db, apexId)!, r, { customers: 150, vehicles: 180, past: 300, future: 30, today });
  fillBookings(db, TenantScope.byId(db, secondId)!, r, { customers: 40, vehicles: 50, past: 60, future: 10, today });
  seedStorage(db, { today });
  seedMarket(db, { today });
  return { apexId, secondId, logins: staff.map((s) => s[1]) };
}

const TIRES: [string, string][] = [['Michelin', 'Primacy 4'], ['Continental', 'PremiumContact 6'], ['Goodyear', 'EfficientGrip'], ['Bridgestone', 'Turanza'], ['Dębica', 'Presto'], ['Hankook', 'Ventus Prime'], ['Nokian', 'Wetproof'], ['Pirelli', 'Cinturato P7'], ['Kleber', 'Dynaxer'], ['Falken', 'Ziex']];
const WINTER: [string, string][] = [['Michelin', 'Alpin 6'], ['Continental', 'WinterContact TS 870'], ['Nokian', 'WR Snowproof'], ['Dębica', 'Frigo 2'], ['Goodyear', 'UltraGrip 9+']];
const SIZES = ['195/65 R15', '205/55 R16', '215/55 R17', '225/45 R17', '225/40 R18', '235/55 R18', '215/65 R16C', '205/60 R16', '245/45 R19', '185/65 R15'];

/**
 * Dane demo przechowalni (fikcyjne). Działa też na istniejącej bazie: pomija firmy,
 * które mają już miejsca w magazynie. Grudzień: w magazynie głównie opony letnie.
 */
export function seedStorage(db: DB, opts: { today?: string } = {}) {
  const today = opts.today ?? localNow().date;
  const r = rng(5052026);
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const tenants = db.prepare(`SELECT id, slug FROM tenants WHERE status IN ('demo','trial')`).all() as any[];
  const done: string[] = [];
  for (const t of tenants) {
    const scope = TenantScope.byId(db, t.id)!;
    if (scope.one<any>(`SELECT COUNT(*) n FROM storage_locations WHERE tenant_id = ?`)!.n > 0) continue;
    const worker = scope.one<any>(`SELECT id FROM users WHERE tenant_id = ? AND role IN ('storekeeper','owner') ORDER BY role = 'storekeeper' DESC LIMIT 1`)?.id ?? null;
    const big = t.slug === 'apex-opony';
    for (const rack of big ? ['A', 'B', 'C'] : ['A', 'B']) addLocations(scope, worker, { rack, shelves: big ? 4 : 3, positions: big ? 6 : 5 });
    // Klienci z wizytą "odbiór z przechowalni" w najbliższych dniach muszą mieć komplet w magazynie.
    const pickupCustomers = scope.all<any>(`SELECT DISTINCT b.customer_id FROM bookings b JOIN services s ON s.tenant_id = b.tenant_id AND s.code = b.service_code AND s.storage_pickup = 1
      WHERE b.tenant_id = ? AND b.date >= ? AND b.status NOT IN ('cancelled','no_show','done')`, today).map((x) => x.customer_id);
    const vehicles = scope.all<any>(`SELECT v.id, v.plate, v.customer_id FROM vehicles v WHERE v.tenant_id = ? ORDER BY v.plate`);
    const byCustomer = new Map<string, any>();
    for (const v of vehicles) if (!byCustomer.has(v.customer_id)) byCustomer.set(v.customer_id, v);
    const others = [...byCustomer.keys()].filter((c) => !pickupCustomers.includes(c));
    const chosen = [...pickupCustomers.filter((c) => byCustomer.has(c)), ...others.sort(() => r() - 0.5).slice(0, big ? 52 : 16)];
    const places = scope.all<any>(`SELECT code FROM storage_locations WHERE tenant_id = ? ORDER BY rack, shelf, pos`).map((x) => x.code).sort(() => r() - 0.5);
    let i = 0;
    for (const cid of chosen) {
      const v = byCustomer.get(cid);
      const winter = r() < 0.1;
      const [brand, model] = pick(winter ? WINTER : TIRES);
      const monthsAgo = 1 + Math.floor(r() * 3);
      const storedAt = addMonths(today, -monthsAgo);
      const rims = pick(['none', 'none', 'steel', 'alloy'] as const);
      const now = new Date(storedAt + 'T10:00:00Z');
      const year = 18 + Math.floor(r() * 7);
      const tread = 1.4 + r() * 6.4;
      const set = intakeSet(db, scope, worker, {
        customerId: cid, plate: v.plate, season: winter ? 'winter' : 'summer', brand, tireModel: model, size: pick(SIZES),
        dot: `${String(1 + Math.floor(r() * 50)).padStart(2, '0')}${year}`, tread: tread.toFixed(1), qty: r() < 0.93 ? 4 : 2,
        rims, condition: tread < 1.6 ? 'replace' : tread < 3 ? 'worn' : 'good', location: places[i++],
        notes: r() < 0.15 ? pick(['Jedna opona z łatką', 'Klient prosi o wyważenie przy wymianie', 'Felga lewy przód lekko porysowana', 'Śruby w worku']) : '',
        paid: r() < 0.8, months: 6, feeGr: undefined,
      }, now);
      // Daty historii jak przy prawdziwym przyjęciu.
      scope.run(`UPDATE storage_events SET at = ?2 WHERE tenant_id = ?1 AND set_id = ?3`, storedAt + 'T10:00:00.000Z', set.id);
      scope.run(`UPDATE tire_sets SET created_at = ?2, updated_at = ?2 WHERE tenant_id = ?1 AND id = ?3`, storedAt + 'T10:00:00.000Z', set.id);
      if (pickupCustomers.includes(cid) && r() < 0.4) prepareSet(db, scope, worker, set.id, true);
      if (i >= places.length) break;
    }
    // Kilka kompletów kończy okres przechowania w najbliższym miesiącu.
    const some = scope.all<any>(`SELECT id FROM tire_sets WHERE tenant_id = ? AND status = 'stored' LIMIT 6`);
    some.forEach((s, k) => scope.run(`UPDATE tire_sets SET paid_until = ?2 WHERE tenant_id = ?1 AND id = ?3`, addDays(today, k * 5 - 3), s.id));
    // Historia: komplety już wydane klientom.
    const old = scope.all<any>(`SELECT id FROM tire_sets WHERE tenant_id = ? AND status = 'stored' ORDER BY number DESC LIMIT ?`, big ? 6 : 2);
    for (const s of old) releaseSet(db, scope, worker, s.id, 'wydano przy wymianie');
    done.push(t.slug);
  }
  return done;
}

// Demo porównywarki: położenie warsztatów i trzy dodatkowe fikcyjne warsztaty w okolicy.
const MARKET_DEMO: { slug: string; name: string; city: string; address: string; phone: string; lat: number; lng: number; accent: string; pct: number; stations: number; about: string }[] = [
  { slug: 'guma-serwis-zory', name: 'GUMA-SERWIS Żory', city: 'Żory', address: 'ul. Wymyślona 3, 44-240 Żory', phone: '32 222 22 22', lat: 50.0449, lng: 18.7003, accent: '#22C55E', pct: 95, stations: 2, about: 'Mały rodzinny warsztat, szybka wymiana i wyważanie.' },
  { slug: 'opony-express-wodzislaw', name: 'Opony Express Wodzisław', city: 'Wodzisław Śląski', address: 'ul. Przykładowa 8, 44-300 Wodzisław Śląski', phone: '32 333 33 33', lat: 50.0036, lng: 18.4614, accent: '#A855F7', pct: 105, stations: 3, about: 'Duża przechowalnia opon, obsługa SUV i aut dostawczych.' },
  { slug: 'kolo-plus-pszczyna', name: 'Koło Plus Pszczyna', city: 'Pszczyna', address: 'ul. Fikcyjna 21, 43-200 Pszczyna', phone: '32 444 44 44', lat: 49.9790, lng: 18.9540, accent: '#EAB308', pct: 112, stations: 2, about: 'Opony premium i felgi aluminiowe, mobilna wulkanizacja.' },
];
export function seedMarket(db: DB, opts: { today?: string } = {}) {
  const today = opts.today ?? localNow().date;
  const done: string[] = [];
  const setPos = db.prepare(`UPDATE tenants SET lat = ?, lng = ?, listed = 1, about = CASE WHEN about = '' THEN ? ELSE about END WHERE slug = ? AND lat IS NULL`);
  if (Number(setPos.run(49.9566, 18.5845, 'Wymiana opon bez kolejki, przechowalnia z kodami QR.', 'apex-opony').changes)) done.push('apex-opony');
  if (Number(setPos.run(50.0971, 18.5418, 'Serwis opon w centrum Rybnika.', 'oponex-rybnik').changes)) done.push('oponex-rybnik');
  const r = rng(6062026);
  for (const d of MARKET_DEMO) {
    if (db.prepare(`SELECT 1 FROM tenants WHERE slug = ?`).get(d.slug)) continue;
    const id = tx(db, () => insertTenant(db, {
      slug: d.slug, name: d.name, city: d.city, address: d.address, phone: d.phone, theme: { accent: d.accent, mode: 'dark' }, stations: d.stations, priceFactorPct: d.pct,
      hours: [[1, 480, 1020, null, null], [2, 480, 1020, null, null], [3, 480, 1020, null, null], [4, 480, 1020, null, null], [5, 480, 1020, null, null], [6, 480, 780, null, null]],
    }, 'demo', 'BASIC'));
    db.prepare(`UPDATE tenants SET lat = ?, lng = ?, listed = 1, about = ? WHERE id = ?`).run(d.lat, d.lng, d.about, id);
    fillBookings(db, TenantScope.byId(db, id)!, r, { customers: 25, vehicles: 30, past: 30, future: 6 + Math.floor(r() * 10), today });
    done.push(d.slug);
  }
  return done;
}
