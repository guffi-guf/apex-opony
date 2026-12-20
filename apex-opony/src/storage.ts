import type { DB } from './db.ts';
import { tx, nowIso } from './db.ts';
import type { TenantScope } from './tenant.ts';
import { BookingError, localNow } from './booking.ts';
import { isDate } from './availability.ts';
import { uid, randomToken } from './security.ts';
import { addDays } from './calendar.ts';

// ---------- Przechowalnia opon (etap 5) ----------
// Komplet opon ma numer (np. AP-PO-0042), losowy kod do QR i miejsce w magazynie.
// Kod QR prowadzi do karty kompletu w panelu; bez zalogowania nic nie pokazuje.

export const SEASONS = { summer: 'Letnie', winter: 'Zimowe', allseason: 'Całoroczne' } as const;
export const RIMS = { none: 'Same opony', steel: 'Na felgach stalowych', alloy: 'Na felgach aluminiowych' } as const;
export const CONDITIONS = { good: 'Dobry', worn: 'Do obserwacji', replace: 'Do wymiany' } as const;
const STATUS_ACTIVE = `('stored','prepared')`;

const clean = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const SIZE_RE = /^\d{3}\/\d{2}\s?Z?R\s?\d{2}(\.\d)?C?$/i;

function normSize(s: unknown) {
  const v = clean(s, 20).toUpperCase().replace(/\s+/g, '');
  if (!SIZE_RE.test(v)) throw new BookingError('BAD_INPUT', 'Podaj rozmiar w formacie 205/55 R16');
  return v.replace(/(Z?R)/, ' $1');
}
function normPlate(s: unknown) { return clean(s, 12).toUpperCase().replace(/\s+/g, ''); }

// ---------- miejsca w magazynie ----------
export function addLocations(scope: TenantScope, userId: string, inp: { rack: string; shelves: number; positions: number }) {
  const rack = clean(inp.rack, 3).toUpperCase();
  const shelves = Math.trunc(Number(inp.shelves)), positions = Math.trunc(Number(inp.positions));
  if (!/^[A-Z0-9]{1,3}$/.test(rack)) throw new BookingError('BAD_INPUT', 'Oznaczenie regału: 1–3 litery lub cyfry');
  if (!(shelves >= 1 && shelves <= 10 && positions >= 1 && positions <= 30)) throw new BookingError('BAD_INPUT', 'Półki 1–10, miejsca na półce 1–30');
  const before = scope.one<any>(`SELECT COUNT(*) n FROM storage_locations WHERE tenant_id = ? AND active = 1`)!.n;
  for (let s = 1; s <= shelves; s++) for (let p = 1; p <= positions; p++) {
    const code = `${rack}-${s}-${p}`;
    scope.run(`INSERT INTO storage_locations (tenant_id, id, code, rack, shelf, pos) VALUES (?,?,?,?,?,?) ON CONFLICT (tenant_id, code) DO UPDATE SET active = 1`,
      uid(), code, rack, s, p);
  }
  const added = scope.one<any>(`SELECT COUNT(*) n FROM storage_locations WHERE tenant_id = ? AND active = 1`)!.n - before;
  scope.audit(userId, 'storage.locations.add', 'storage_locations', rack, { shelves, positions });
  return { rack, added };
}

/** Mapa magazynu: każde miejsce z kompletem, który tam leży (albo puste). */
export function locationMap(scope: TenantScope) {
  const rows = scope.all<any>(`SELECT l.id, l.code, l.rack, l.shelf, l.pos,
      t.id AS set_id, t.number, t.season, t.status, v.plate
    FROM storage_locations l
    LEFT JOIN tire_sets t ON t.tenant_id = l.tenant_id AND t.location_id = l.id AND t.status IN ${STATUS_ACTIVE}
    LEFT JOIN vehicles v ON v.id = t.vehicle_id
    WHERE l.tenant_id = ? AND l.active = 1 ORDER BY l.rack, l.shelf, l.pos`);
  const racks: Record<string, any[]> = {};
  for (const r of rows) (racks[r.rack] ??= []).push(r);
  const total = rows.length, used = rows.filter((r) => r.set_id).length;
  return { racks: Object.entries(racks).map(([rack, places]) => ({ rack, shelves: Math.max(...places.map((p) => p.shelf)), positions: Math.max(...places.map((p) => p.pos)), places })), total, used, free: total - used };
}

function locationByCode(scope: TenantScope, code: unknown) {
  const c = clean(code, 12).toUpperCase();
  const l = scope.one<any>(`SELECT * FROM storage_locations WHERE tenant_id = ? AND code = ? AND active = 1`, c);
  if (!l) throw new BookingError('BAD_INPUT', `Nie ma miejsca ${c || '(puste)'} w magazynie`);
  return l;
}
function firstFree(scope: TenantScope) {
  return scope.one<any>(`SELECT l.* FROM storage_locations l WHERE l.tenant_id = ? AND l.active = 1 AND NOT EXISTS (
    SELECT 1 FROM tire_sets t WHERE t.tenant_id = l.tenant_id AND t.location_id = l.id AND t.status IN ${STATUS_ACTIVE})
    ORDER BY l.rack, l.shelf, l.pos LIMIT 1`);
}
function assertFree(scope: TenantScope, locId: string, exceptSet = '') {
  const t = scope.one<any>(`SELECT number FROM tire_sets WHERE tenant_id = ? AND location_id = ? AND status IN ${STATUS_ACTIVE} AND id != ?`, locId, exceptSet);
  if (t) throw new BookingError('SLOT_TAKEN', `To miejsce zajmuje już komplet ${t.number}`);
}

// ---------- komplety ----------
const SET_COLS = `t.id, t.number, t.qr_token, t.season, t.brand, t.model, t.size, t.dot, t.tread_mm, t.qty, t.rims, t.condition, t.notes,
  t.status, t.fee_gr, t.paid, t.stored_at, t.paid_until, t.released_at, t.booking_id, t.customer_id, t.vehicle_id,
  l.code AS location, c.name AS customer, c.phone, v.plate, v.make, v.model AS car_model`;
const SET_FROM = `FROM tire_sets t JOIN customers c ON c.id = t.customer_id
  LEFT JOIN vehicles v ON v.id = t.vehicle_id LEFT JOIN storage_locations l ON l.id = t.location_id`;

export function listSets(scope: TenantScope, f: { q?: string; status?: string; season?: string } = {}) {
  const where: string[] = ['t.tenant_id = ?'];
  const p: any[] = [];
  const status = f.status ?? 'active';
  if (status === 'active') where.push(`t.status IN ${STATUS_ACTIVE}`);
  else if (['stored', 'prepared', 'released'].includes(status)) { where.push('t.status = ?'); p.push(status); }
  if (f.season && f.season in SEASONS) { where.push('t.season = ?'); p.push(f.season); }
  const q = clean(f.q, 40).toLowerCase();
  if (q) {
    const like = '%' + q + '%';
    where.push(`(lower(t.number) LIKE ? OR lower(replace(v.plate,' ','')) LIKE ? OR lower(c.name) LIKE ? OR c.phone LIKE ? OR lower(l.code) LIKE ? OR lower(t.size) LIKE ? OR lower(t.brand) LIKE ?)`);
    p.push(like, '%' + q.replace(/\s+/g, '') + '%', like, like, q + '%', like, like);
  }
  return scope.all<any>(`SELECT ${SET_COLS} ${SET_FROM} WHERE ${where.join(' AND ')} ORDER BY t.status = 'released', l.code, t.number LIMIT 300`, ...p);
}

export function getSet(scope: TenantScope, idOrToken: string) {
  const s = scope.one<any>(`SELECT ${SET_COLS} ${SET_FROM} WHERE t.tenant_id = ? AND (t.id = ? OR t.qr_token = ? OR t.number = ?)`, idOrToken, idOrToken, idOrToken);
  if (!s) throw new BookingError('NOT_FOUND', 'Nie znaleziono kompletu');
  const events = scope.all<any>(`SELECT e.kind, e.from_code, e.to_code, e.note, e.at, u.name AS user
    FROM storage_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.tenant_id = ? AND e.set_id = ? ORDER BY e.id DESC`, s.id);
  const others = scope.all<any>(`SELECT t.id, t.number, t.season, t.size, t.status, l.code AS location FROM tire_sets t
    LEFT JOIN storage_locations l ON l.id = t.location_id WHERE t.tenant_id = ? AND t.customer_id = ? AND t.id != ? ORDER BY t.created_at DESC LIMIT 10`, s.customer_id, s.id);
  const nextVisit = scope.one<any>(`SELECT b.id, b.number, b.date, b.start_min, b.status FROM bookings b
    WHERE b.tenant_id = ? AND b.customer_id = ? AND b.date >= ? AND b.status IN ('new','pending','confirmed','arrived','in_progress')
    ORDER BY b.date, b.start_min LIMIT 1`, s.customer_id, localNow().date);
  return { ...s, events, others, nextVisit: nextVisit ?? null };
}

function event(scope: TenantScope, setId: string, kind: string, userId: string | null, e: { from?: string | null; to?: string | null; note?: string } = {}) {
  scope.run(`INSERT INTO storage_events (tenant_id, set_id, kind, from_code, to_code, user_id, note, at) VALUES (?,?,?,?,?,?,?,?)`,
    setId, kind, e.from ?? null, e.to ?? null, userId, clean(e.note, 300), nowIso());
}

export interface IntakeInput {
  customerId?: string; name?: string; phone?: string; plate?: string; make?: string; model?: string;
  season: string; brand?: string; tireModel?: string; size: string; dot?: string; tread?: number | string; qty?: number;
  rims?: string; condition?: string; notes?: string; location?: string; feeGr?: number; paid?: boolean; months?: number; bookingId?: string;
}

/** Przyjęcie kompletu na przechowanie. Miejsce podane albo pierwsze wolne. */
export function intakeSet(db: DB, scope: TenantScope, userId: string, inp: IntakeInput, now?: Date) {
  if (!(inp.season in SEASONS)) throw new BookingError('BAD_INPUT', 'Wybierz sezon opon');
  const rims = (inp.rims ?? 'none') as string;
  if (!(rims in RIMS)) throw new BookingError('BAD_INPUT', 'Nieprawidłowy rodzaj felg');
  const condition = (inp.condition ?? 'good') as string;
  if (!(condition in CONDITIONS)) throw new BookingError('BAD_INPUT', 'Nieprawidłowy stan');
  const size = normSize(inp.size);
  const qty = Math.trunc(Number(inp.qty ?? 4));
  if (!(qty >= 1 && qty <= 8)) throw new BookingError('BAD_INPUT', 'Liczba opon 1–8');
  const treadRaw = inp.tread === '' || inp.tread == null ? null : Number(String(inp.tread).replace(',', '.'));
  if (treadRaw !== null && !(treadRaw >= 0 && treadRaw <= 15)) throw new BookingError('BAD_INPUT', 'Bieżnik 0–15 mm');
  const dot = clean(inp.dot, 20).replace(/\s+/g, ' ');
  if (dot && !/^\d{4}( \d{4})*$/.test(dot)) throw new BookingError('BAD_INPUT', 'DOT to 4 cyfry (tydzień i rok), np. 2423');
  const months = Math.trunc(Number(inp.months ?? 6));
  if (!(months >= 1 && months <= 24)) throw new BookingError('BAD_INPUT', 'Okres przechowania 1–24 miesiące');
  const plate = normPlate(inp.plate);
  if (plate && !/^[A-Z0-9]{4,10}$/.test(plate)) throw new BookingError('BAD_INPUT', 'Nieprawidłowy numer rejestracyjny');
  const defaultFee = scope.one<any>(`SELECT flat_price_gr FROM services WHERE tenant_id = ? AND code = 'storage'`)?.flat_price_gr ?? 0;
  const feeGr = inp.feeGr == null ? defaultFee : Math.trunc(Number(inp.feeGr));
  if (!(feeGr >= 0 && feeGr <= 1_000_000)) throw new BookingError('BAD_INPUT', 'Nieprawidłowa opłata');

  return tx(db, () => {
    let customerId: string;
    if (inp.customerId) {
      const c = scope.one<any>(`SELECT id FROM customers WHERE tenant_id = ? AND id = ?`, inp.customerId);
      if (!c) throw new BookingError('BAD_INPUT', 'Nie znaleziono klienta');
      customerId = c.id;
    } else {
      const name = clean(inp.name, 80);
      const phone = clean(inp.phone, 20).replace(/[\s-]/g, '').replace(/^\+48/, '');
      if (name.length < 2 || !/^\d{9}$/.test(phone)) throw new BookingError('BAD_INPUT', 'Podaj klienta: imię i nazwisko oraz 9-cyfrowy telefon');
      customerId = scope.upsertCustomer({ id: uid(), name, phone, email: '', marketing_consent: 0, source: 'przechowalnia' });
    }
    let vehicleId: string | null = null;
    if (plate) {
      const ex = scope.one<any>(`SELECT id, customer_id, make, model, type FROM vehicles WHERE tenant_id = ? AND replace(plate,' ','') = ?`, plate);
      if (ex && ex.customer_id !== customerId) throw new BookingError('BAD_INPUT', `Auto ${plate} jest przypisane do innego klienta`);
      vehicleId = ex ? ex.id : scope.upsertVehicle({ id: uid(), customer_id: customerId, plate, make: clean(inp.make, 30), model: clean(inp.model, 30), type: 'car' });
    }
    const loc = inp.location ? locationByCode(scope, inp.location) : firstFree(scope);
    if (!loc) throw new BookingError('BAD_INPUT', 'Brak wolnych miejsc w magazynie. Dodaj regał w ustawieniach przechowalni.');
    assertFree(scope, loc.id);
    const today = localNow(now).date;
    const paidUntil = addMonths(today, months);
    const id = uid();
    const number = scope.nextNumber('PO');
    scope.run(`INSERT INTO tire_sets (tenant_id, id, number, qr_token, customer_id, vehicle_id, season, brand, model, size, dot, tread_mm, qty, rims, condition, notes,
        location_id, status, fee_gr, paid, stored_at, paid_until, booking_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'stored',?,?,?,?,?,?,?)`,
      id, number, randomToken(18), customerId, vehicleId, inp.season, clean(inp.brand, 30), clean(inp.tireModel, 40), size, dot,
      treadRaw, qty, rims, condition, clean(inp.notes, 500), loc.id, feeGr, inp.paid ? 1 : 0, today, paidUntil, inp.bookingId ?? null, nowIso(), nowIso());
    event(scope, id, 'in', userId, { to: loc.code, note: inp.paid ? 'opłacone przy przyjęciu' : '' });
    scope.audit(userId, 'storage.in', 'tire_sets', id, { number, location: loc.code });
    return getSet(scope, id);
  });
}

export function addMonths(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

function activeSet(scope: TenantScope, id: string) {
  const s = scope.one<any>(`SELECT t.*, l.code AS location FROM tire_sets t LEFT JOIN storage_locations l ON l.id = t.location_id WHERE t.tenant_id = ? AND t.id = ?`, id);
  if (!s) throw new BookingError('NOT_FOUND', 'Nie znaleziono kompletu');
  if (s.status === 'released') throw new BookingError('BAD_INPUT', 'Ten komplet został już wydany');
  return s;
}

export function moveSet(db: DB, scope: TenantScope, userId: string, id: string, to: unknown) {
  return tx(db, () => {
    const s = activeSet(scope, id);
    const loc = locationByCode(scope, to);
    if (loc.id === s.location_id) return getSet(scope, id);
    assertFree(scope, loc.id, id);
    scope.run(`UPDATE tire_sets SET location_id = ?2, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?4`, loc.id, nowIso(), id);
    event(scope, id, 'move', userId, { from: s.location, to: loc.code });
    scope.audit(userId, 'storage.move', 'tire_sets', id, { from: s.location, to: loc.code });
    return getSet(scope, id);
  });
}

/** Wyjęcie z regału przed wizytą (komplet czeka przy stanowisku, miejsce zostaje zarezerwowane). */
export function prepareSet(db: DB, scope: TenantScope, userId: string, id: string, prepared: boolean) {
  return tx(db, () => {
    const s = activeSet(scope, id);
    scope.run(`UPDATE tire_sets SET status = ?2, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?4`, prepared ? 'prepared' : 'stored', nowIso(), id);
    event(scope, id, prepared ? 'prepare' : 'unprepare', userId, { from: s.location });
    return getSet(scope, id);
  });
}

/** Wydanie klientowi. Miejsce w magazynie się zwalnia. */
export function releaseSet(db: DB, scope: TenantScope, userId: string, id: string, note?: string) {
  return tx(db, () => {
    const s = activeSet(scope, id);
    scope.run(`UPDATE tire_sets SET status = 'released', released_at = ?2, updated_at = ?2 WHERE tenant_id = ?1 AND id = ?3`, nowIso(), id);
    event(scope, id, 'out', userId, { from: s.location, note });
    scope.audit(userId, 'storage.out', 'tire_sets', id, { from: s.location });
    return getSet(scope, id);
  });
}

export function markPaid(scope: TenantScope, userId: string, id: string, months: unknown) {
  const s = activeSet(scope, id);
  const n = Math.trunc(Number(months ?? 6));
  if (!(n >= 0 && n <= 24)) throw new BookingError('BAD_INPUT', 'Okres 0–24 miesiące');
  const base = s.paid ? s.paid_until : s.stored_at;
  const until = n === 0 ? s.paid_until : addMonths(s.paid && s.paid_until > base ? s.paid_until : base, n);
  scope.run(`UPDATE tire_sets SET paid = 1, paid_until = ?2, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?4`, until, nowIso(), id);
  event(scope, id, 'paid', userId, { note: `opłacone do ${until}` });
  return getSet(scope, id);
}

export function updateSet(scope: TenantScope, userId: string, id: string, inp: Partial<IntakeInput>) {
  const s = activeSet(scope, id);
  const cond = inp.condition ?? s.condition;
  if (!(cond in CONDITIONS)) throw new BookingError('BAD_INPUT', 'Nieprawidłowy stan');
  const tread = inp.tread === undefined ? s.tread_mm : inp.tread === '' || inp.tread === null ? null : Number(String(inp.tread).replace(',', '.'));
  if (tread !== null && !(tread >= 0 && tread <= 15)) throw new BookingError('BAD_INPUT', 'Bieżnik 0–15 mm');
  const notes = inp.notes === undefined ? s.notes : clean(inp.notes, 500);
  scope.run(`UPDATE tire_sets SET condition = ?2, tread_mm = ?3, notes = ?4, updated_at = ?5 WHERE tenant_id = ?1 AND id = ?6`, cond, tread, notes, nowIso(), id);
  event(scope, id, 'edit', userId, { note: 'zmiana opisu' });
  return getSet(scope, id);
}

/** Przypomnienie o kończącym się okresie przechowania. W trybie demo tylko zapis, bez wysyłki. */
export function remindSet(scope: TenantScope, userId: string, id: string) {
  const s = activeSet(scope, id);
  const c = scope.one<any>(`SELECT phone FROM customers WHERE tenant_id = ? AND id = ?`, s.customer_id)!;
  const body = `${scope.t.name}: przechowanie Twoich opon (${s.number}) jest opłacone do ${s.paid_until}. Umów odbiór lub przedłuż: ${scope.t.phone}.`;
  const nid = uid();
  scope.run(`INSERT INTO notifications (tenant_id, id, channel, recipient, kind, body, status, cost_gr, set_id, created_at) VALUES (?,?,?,?,?,?,'demo',0,?,?)`,
    nid, 'sms', c.phone, 'storage.expiring', body, id, nowIso());
  event(scope, id, 'remind', userId, { note: 'SMS (demo, nie wysłano)' });
  return { id: nid, body, demo: true };
}

/** Pulpit przechowalni: liczby, komplety do przygotowania na najbliższe wizyty, kończące się okresy. */
export function storageOverview(scope: TenantScope, now?: Date) {
  const today = localNow(now).date;
  const map = locationMap(scope);
  const n = (w: string, ...p: any[]) => scope.one<any>(`SELECT COUNT(*) n FROM tire_sets WHERE tenant_id = ? AND ${w}`, ...p)!.n as number;
  // Wizyty "odbiór z przechowalni" na 7 dni do przodu i komplety tych klientów.
  const visits = scope.all<any>(`SELECT b.id, b.number, b.date, b.start_min, b.customer_id, c.name AS customer, v.plate
    FROM bookings b JOIN services s ON s.tenant_id = b.tenant_id AND s.code = b.service_code AND s.storage_pickup = 1
    JOIN customers c ON c.id = b.customer_id JOIN vehicles v ON v.id = b.vehicle_id
    WHERE b.tenant_id = ? AND b.date BETWEEN ? AND ? AND b.status IN ('new','pending','confirmed','arrived','in_progress')
    ORDER BY b.date, b.start_min`, today, addDays(today, 7));
  const toPrepare = visits.map((b) => {
    const sets = scope.all<any>(`SELECT t.id, t.number, t.season, t.size, t.status, l.code AS location FROM tire_sets t
      LEFT JOIN storage_locations l ON l.id = t.location_id
      WHERE t.tenant_id = ? AND t.customer_id = ? AND t.status IN ${STATUS_ACTIVE} ORDER BY t.stored_at`, b.customer_id);
    const h = Math.floor(b.start_min / 60), m = b.start_min % 60;
    return { booking: { id: b.id, number: b.number, date: b.date, time: `${h}:${String(m).padStart(2, '0')}`, customer: b.customer, plate: b.plate }, sets };
  });
  const expiring = scope.all<any>(`SELECT ${SET_COLS} ${SET_FROM} WHERE t.tenant_id = ? AND t.status IN ${STATUS_ACTIVE} AND t.paid_until <= ? ORDER BY t.paid_until LIMIT 50`, addDays(today, 30));
  return {
    today,
    places: { total: map.total, used: map.used, free: map.free },
    stored: n(`status IN ${STATUS_ACTIVE}`),
    prepared: n(`status = 'prepared'`),
    unpaid: n(`status IN ${STATUS_ACTIVE} AND paid = 0`),
    bySeason: scope.all<any>(`SELECT season, COUNT(*) n FROM tire_sets WHERE tenant_id = ? AND status IN ${STATUS_ACTIVE} GROUP BY season`),
    toPrepare, expiring,
  };
}

/** Kody do etykiet: dla podanych kompletów albo wszystkich w magazynie. */
export function labels(scope: TenantScope, ids: string[]) {
  const all = scope.all<any>(`SELECT t.id, t.number, t.qr_token, t.season, t.size, t.qty, t.rims, t.brand, l.code AS location, v.plate, c.name AS customer
    FROM tire_sets t JOIN customers c ON c.id = t.customer_id LEFT JOIN vehicles v ON v.id = t.vehicle_id LEFT JOIN storage_locations l ON l.id = t.location_id
    WHERE t.tenant_id = ? AND t.status IN ${STATUS_ACTIVE} ORDER BY l.code`);
  const pick = ids.length ? all.filter((r) => ids.includes(r.id)) : all;
  // Na etykiecie tylko nazwisko (bez telefonu), żeby nie wystawiać danych osobowych na regale.
  return pick.map(({ customer, ...r }) => ({ ...r, surname: String(customer).split(' ').slice(-1)[0] }));
}
