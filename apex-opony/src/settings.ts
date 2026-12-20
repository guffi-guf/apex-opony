import type { DB } from './db.ts';
import { tx } from './db.ts';
import type { TenantScope } from './tenant.ts';
import { BookingError, localNow } from './booking.ts';
import { minToTime } from './availability.ts';
import { uid } from './security.ts';

// ---------- Ustawienia warsztatu (właściciel) ----------
// Dane firmy, godziny otwarcia, stanowiska i cały cennik. Każda zmiana trafia do dziennika (audit_log).

const bad = (m: string) => new BookingError('BAD_INPUT', m);
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const int = (v: unknown, min: number, max: number, what: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${what}: podaj liczbę całkowitą od ${min} do ${max}`);
  return n;
};
const money = (v: unknown, what: string) => int(v, 0, 10_000_000, what); // grosze, maks. 100 000 zł
function hhmm(t: unknown, what: string) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? '').trim());
  if (!m || +m[1] > 23 || +m[2] > 59 || +m[2] % 15) throw bad(`${what}: podaj godzinę co 15 minut, np. 8:00`);
  return +m[1] * 60 + +m[2];
}

export function getSettings(scope: TenantScope) {
  const t = scope.t;
  const hours = scope.allHours();
  const rp = scope.all<any>(`SELECT service_code, rim, size, price_set_gr FROM rim_prices WHERE tenant_id = ? ORDER BY service_code, rim, size`);
  const rimPrices: Record<string, Record<string, Record<number, number>>> = {};
  for (const r of rp) ((rimPrices[r.service_code] ??= {})[r.rim] ??= {})[r.size] = r.price_set_gr;
  return {
    workshop: { slug: t.slug, name: t.name, city: t.city, address: t.address, phone: t.phone, plan: t.plan, status: t.status, storage_prep_minutes: t.storage_prep_minutes, listed: !!t.listed, lat: t.lat ?? null, lng: t.lng ?? null, about: t.about ?? '' },
    hours: [1, 2, 3, 4, 5, 6, 0].map((dow) => {
      const h = hours.find((x) => x.dow === dow);
      return h ? { dow, closed: false, open: minToTime(h.open_min), close: minToTime(h.close_min), breakFrom: h.break_start == null ? '' : minToTime(h.break_start), breakTo: h.break_end == null ? '' : minToTime(h.break_end) }
        : { dow, closed: true, open: '8:00', close: '16:00', breakFrom: '', breakTo: '' };
    }),
    stations: scope.all<any>(`SELECT id, name, active, sort FROM stations WHERE tenant_id = ? ORDER BY sort, name`),
    services: scope.all<any>(`SELECT code, name, pricing, flat_price_gr, per_wheel_price_gr, base_minutes, per_wheel_minutes, storage_pickup, active FROM services WHERE tenant_id = ? ORDER BY sort`),
    rimPrices,
    vehicleTypes: scope.all<any>(`SELECT code, label, factor_pct, extra_minutes FROM vehicle_types WHERE tenant_id = ? ORDER BY sort`),
    surcharges: scope.all<any>(`SELECT code, label, amount_gr, per_wheel, minutes, kind FROM surcharges WHERE tenant_id = ? ORDER BY kind, code`),
  };
}

export function saveWorkshop(db: DB, scope: TenantScope, userId: string, w: any) {
  const name = clean(w?.name, 60), city = clean(w?.city, 60), address = clean(w?.address, 120);
  const phone = clean(w?.phone, 20);
  if (name.length < 2) throw bad('Podaj nazwę warsztatu');
  if (!/^[+\d][\d ]{6,18}$/.test(phone)) throw bad('Podaj telefon warsztatu, np. 32 000 00 00');
  if (address.length < 5) throw bad('Podaj adres warsztatu');
  const prep = int(w?.storage_prep_minutes ?? scope.t.storage_prep_minutes, 0, 2880, 'Czas na przygotowanie opon z przechowalni (min)');
  const about = w?.about === undefined ? (scope.t.about ?? '') : clean(w.about, 200);
  const num = (v: unknown) => (v === '' || v == null ? null : Number(String(v).replace(',', '.')));
  const lat = w?.lat === undefined ? (scope.t.lat ?? null) : num(w.lat), lng = w?.lng === undefined ? (scope.t.lng ?? null) : num(w.lng);
  if ((lat == null) !== (lng == null) || (lat != null && !(lat >= -90 && lat <= 90 && lng! >= -180 && lng! <= 180))) throw bad('Położenie: podaj obie współrzędne, np. 49.9566 i 18.5845');
  const listed = w?.listed === undefined ? (scope.t.listed ?? 0) : w.listed ? 1 : 0;
  if (listed && lat == null) throw bad('Żeby pokazać warsztat w porównywarce, ustaw jego położenie na mapie');
  tx(db, () => {
    db.prepare(`UPDATE tenants SET name = ?, city = ?, address = ?, phone = ?, storage_prep_minutes = ?, about = ?, lat = ?, lng = ?, listed = ? WHERE id = ?`).run(name, city, address, phone, prep, about, lat, lng, listed, scope.id);
    scope.audit(userId, 'settings.workshop', 'tenant', scope.id, { name, city, listed });
  });
  Object.assign(scope.t, { name, city, address, phone, storage_prep_minutes: prep, about, lat, lng, listed });
  return getSettings(scope);
}

export function saveHours(db: DB, scope: TenantScope, userId: string, days: any[]) {
  if (!Array.isArray(days) || days.length !== 7) throw bad('Podaj godziny dla 7 dni tygodnia');
  const rows = days.map((d) => {
    const dow = int(d?.dow, 0, 6, 'Dzień tygodnia');
    if (d.closed) return { dow, closed: true } as const;
    const label = ['niedziela', 'poniedziałek', 'wtorek', 'środa', 'czwartek', 'piątek', 'sobota'][dow];
    const open = hhmm(d.open, `Otwarcie (${label})`), close = hhmm(d.close, `Zamknięcie (${label})`);
    if (close - open < 60) throw bad(`${label}: warsztat musi być otwarty co najmniej godzinę`);
    let bs: number | null = null, be: number | null = null;
    if (d.breakFrom || d.breakTo) {
      bs = hhmm(d.breakFrom, `Przerwa od (${label})`); be = hhmm(d.breakTo, `Przerwa do (${label})`);
      if (!(bs > open && be > bs && be < close)) throw bad(`${label}: przerwa musi być w godzinach pracy`);
    }
    return { dow, closed: false, open, close, bs, be } as const;
  });
  if (new Set(rows.map((r) => r.dow)).size !== 7) throw bad('Każdy dzień tygodnia raz');
  if (rows.every((r) => r.closed)) throw bad('Warsztat musi być otwarty przynajmniej jeden dzień');
  tx(db, () => {
    scope.run(`DELETE FROM opening_hours WHERE tenant_id = ?`);
    for (const r of rows) if (!r.closed) scope.run(`INSERT INTO opening_hours (tenant_id, dow, open_min, close_min, break_start, break_end) VALUES (?,?,?,?,?,?)`, r.dow, r.open, r.close, r.bs, r.be);
    scope.audit(userId, 'settings.hours', 'tenant', scope.id);
  });
  return getSettings(scope);
}

export function addStation(scope: TenantScope, userId: string, name: unknown) {
  const n = clean(name, 40);
  if (n.length < 2) throw bad('Podaj nazwę stanowiska');
  const count = scope.one<any>(`SELECT COUNT(*) n FROM stations WHERE tenant_id = ?`)!.n;
  if (count >= 20) throw bad('Maksymalnie 20 stanowisk');
  scope.run(`INSERT INTO stations (tenant_id, id, name, sort) VALUES (?,?,?,?)`, uid(), n, count + 1);
  scope.audit(userId, 'settings.station.add', 'station', null, { name: n });
  return getSettings(scope);
}

export function updateStation(scope: TenantScope, userId: string, id: string, s: any) {
  const st = scope.one<any>(`SELECT * FROM stations WHERE tenant_id = ? AND id = ?`, id);
  if (!st) throw new BookingError('NOT_FOUND', 'Nie znaleziono stanowiska');
  const name = s?.name === undefined ? st.name : clean(s.name, 40);
  if (name.length < 2) throw bad('Podaj nazwę stanowiska');
  const active = s?.active === undefined ? st.active : s.active ? 1 : 0;
  if (!active && st.active) {
    const left = scope.one<any>(`SELECT COUNT(*) n FROM stations WHERE tenant_id = ? AND active = 1 AND id != ?`, id)!.n;
    if (!left) throw bad('Musi zostać przynajmniej jedno aktywne stanowisko');
    const future = scope.one<any>(`SELECT COUNT(*) n FROM bookings WHERE tenant_id = ? AND station_id = ? AND date >= ? AND status IN ('new','pending','confirmed','arrived','in_progress','ready')`, id, localNow().date)!.n;
    if (future) throw bad(`Na tym stanowisku są ${future} zaplanowane wizyty. Najpierw przenieś je w kalendarzu.`);
  }
  scope.run(`UPDATE stations SET name = ?2, active = ?3 WHERE tenant_id = ?1 AND id = ?4`, name, active, id);
  scope.audit(userId, 'settings.station', 'station', id, { name, active });
  return getSettings(scope);
}

export function savePrices(db: DB, scope: TenantScope, userId: string, p: any) {
  const services = Array.isArray(p?.services) ? p.services : [];
  const vehicles = Array.isArray(p?.vehicleTypes) ? p.vehicleTypes : [];
  const surch = Array.isArray(p?.surcharges) ? p.surcharges : [];
  const rims = p?.rimPrices && typeof p.rimPrices === 'object' ? p.rimPrices : {};
  const known = new Set(scope.all<any>(`SELECT code FROM services WHERE tenant_id = ?`).map((s) => s.code));
  tx(db, () => {
    for (const s of services) {
      if (!known.has(s?.code)) throw bad('Nieznana usługa');
      const name = clean(s.name, 60);
      if (name.length < 2) throw bad('Podaj nazwę usługi');
      scope.run(`UPDATE services SET name = ?2, flat_price_gr = ?3, per_wheel_price_gr = ?4, base_minutes = ?5, per_wheel_minutes = ?6, active = ?7 WHERE tenant_id = ?1 AND code = ?8`,
        name, money(s.flat_price_gr, `${name} – cena`), money(s.per_wheel_price_gr, `${name} – cena za koło`),
        int(s.base_minutes, 0, 600, `${name} – czas`), int(s.per_wheel_minutes, 0, 120, `${name} – czas na koło`), s.active ? 1 : 0, s.code);
    }
    if (!scope.one<any>(`SELECT 1 FROM services WHERE tenant_id = ? AND active = 1`)) throw bad('Musi zostać przynajmniej jedna aktywna usługa');
    for (const [code, byRim] of Object.entries(rims)) {
      if (!known.has(code)) throw bad('Nieznana usługa w cenach felg');
      for (const rim of ['steel', 'alloy']) for (const [size, gr] of Object.entries((byRim as any)?.[rim] ?? {})) {
        const sz = int(size, 10, 26, 'Rozmiar felgi');
        scope.run(`INSERT INTO rim_prices (tenant_id, service_code, rim, size, price_set_gr) VALUES (?,?,?,?,?)
          ON CONFLICT (tenant_id, service_code, rim, size) DO UPDATE SET price_set_gr = excluded.price_set_gr`, code, rim, sz, money(gr, `Cena ${rim === 'steel' ? 'stal' : 'alu'} R${sz}`));
      }
    }
    for (const v of vehicles) {
      const r = scope.run(`UPDATE vehicle_types SET factor_pct = ?2, extra_minutes = ?3 WHERE tenant_id = ?1 AND code = ?4`,
        int(v?.factor_pct, 50, 500, 'Mnożnik ceny pojazdu (%)'), int(v?.extra_minutes, 0, 240, 'Dodatkowy czas pojazdu'), v?.code);
      if (!Number(r.changes)) throw bad('Nieznany rodzaj pojazdu');
    }
    for (const s of surch) {
      const r = scope.run(`UPDATE surcharges SET amount_gr = ?2 WHERE tenant_id = ?1 AND code = ?3`, money(s?.amount_gr, 'Dopłata'), s?.code);
      if (!Number(r.changes)) throw bad('Nieznana dopłata');
    }
    scope.audit(userId, 'settings.prices', 'tenant', scope.id);
  });
  return getSettings(scope);
}
