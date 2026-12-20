import type { DB } from './db.ts';
import { tx, nowIso } from './db.ts';
import type { TenantScope } from './tenant.ts';
import { BookingError, createBooking, localNow, availability, type CustomerInput } from './booking.ts';
import { slotsOf, isDate, timeToMin, minToTime, dowOf, roundUp, freeStarts } from './availability.ts';
import type { QuoteInput } from './pricing.ts';
import { uid } from './security.ts';

const ACTIVE = ['new', 'pending', 'confirmed', 'arrived', 'in_progress', 'ready'];
const DAY_MS = 86_400_000;
export const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T12:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);

function checkRange(from: string, to: string, maxDays = 62) {
  if (!isDate(from) || !isDate(to) || to < from) throw new BookingError('BAD_INPUT', 'Nieprawidłowy zakres dat');
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS > maxDays) throw new BookingError('BAD_INPUT', 'Za duży zakres dat');
}

/** Wszystko, czego potrzebuje kalendarz dla zakresu dat. */
export function calendarRange(scope: TenantScope, from: string, to: string) {
  checkRange(from, to);
  const bookings = scope.all<any>(`SELECT b.id, b.number, b.date, b.start_min, b.end_min, b.status, b.station_id, b.employee_id,
      b.service_code, b.total_gr, b.source, b.notes, b.quote_json, c.name AS customer, c.phone, v.plate, v.make, v.model
    FROM bookings b JOIN customers c ON c.id = b.customer_id JOIN vehicles v ON v.id = b.vehicle_id
    WHERE b.tenant_id = ? AND b.date BETWEEN ? AND ? ORDER BY b.date, b.start_min`, from, to)
    .map(({ quote_json, ...b }) => {
      const q = JSON.parse(quote_json);
      return { ...b, time: minToTime(b.start_min), end: minToTime(b.end_min), service: q.lines[0]?.label ?? b.service_code, lines: q.lines };
    });
  return {
    from, to, bookings,
    stations: scope.stations(),
    hours: scope.allHours(),
    closures: scope.all<any>(`SELECT id, date, station_id, start_min, end_min, reason FROM closures WHERE tenant_id = ? AND date BETWEEN ? AND ? ORDER BY date, start_min`, from, to),
    employees: scope.all<any>(`SELECT id, name, role FROM users WHERE tenant_id = ? AND active = 1 AND role IN ('mechanic','manager','owner') ORDER BY name`),
  };
}

function assertFits(scope: TenantScope, date: string, stationId: string, start: number, end: number) {
  const h = scope.hours(dowOf(date));
  if (!h) throw new BookingError('BAD_INPUT', 'Warsztat jest tego dnia zamknięty');
  if (start < h.open_min || end > h.close_min) throw new BookingError('BAD_INPUT', `Wizyta musi zmieścić się w godzinach ${minToTime(h.open_min)}–${minToTime(h.close_min)}`);
  if (!scope.stations().some((s) => s.id === stationId)) throw new BookingError('BAD_INPUT', 'Nieznane stanowisko');
  const blocked = scope.closures(date).some((c) => (c.station_id === null || c.station_id === stationId) && c.start_min < end && start < c.end_min);
  if (blocked) throw new BookingError('SLOT_TAKEN', 'Ten czas jest zablokowany');
}

/**
 * Przeniesienie wizyty (przeciąganie w kalendarzu): inna godzina, dzień lub stanowisko.
 * Pracownik może świadomie ustawić wizytę w przerwie – liczą się godziny otwarcia,
 * blokady i zajętość stanowiska (pilnowana przez klucz w bazie).
 */
export function moveBooking(db: DB, scope: TenantScope, userId: string, id: string, to: { date: string; time: string; stationId: string }) {
  if (!isDate(to.date)) throw new BookingError('BAD_INPUT', 'Nieprawidłowa data');
  let start: number;
  try { start = timeToMin(to.time); } catch { throw new BookingError('BAD_INPUT', 'Nieprawidłowa godzina'); }
  if (start % scope.t.slot_minutes) throw new BookingError('BAD_INPUT', `Godzina musi wypadać co ${scope.t.slot_minutes} min`);
  try {
    return tx(db, () => {
      const b = scope.bookingById(id);
      if (!b) throw new BookingError('NOT_FOUND', 'Nie znaleziono rezerwacji');
      if (!ACTIVE.includes(b.status)) throw new BookingError('BAD_STATE', 'Tej wizyty nie można już przenieść');
      const dur = b.end_min - b.start_min;
      assertFits(scope, to.date, to.stationId, start, start + dur);
      scope.deleteSlots(id);
      scope.insertSlots(id, to.stationId, to.date, slotsOf(start, dur, scope.t.slot_minutes));
      scope.updateBooking(id, { date: to.date, start_min: start, end_min: start + dur, station_id: to.stationId });
      scope.audit(userId, 'booking.move', 'booking', id, { from: [b.date, b.start_min, b.station_id], to: [to.date, start, to.stationId] });
      return { id, date: to.date, time: minToTime(start), end: minToTime(start + dur), stationId: to.stationId, freed: { date: b.date } };
    });
  } catch (e: any) {
    if (e instanceof BookingError) throw e;
    if (/UNIQUE|PRIMARY KEY/i.test(String(e?.message))) throw new BookingError('SLOT_TAKEN', 'Stanowisko jest w tym czasie zajęte');
    throw e;
  }
}

export function assignEmployee(scope: TenantScope, userId: string, id: string, employeeId: string | null) {
  const b = scope.bookingById(id);
  if (!b) throw new BookingError('NOT_FOUND', 'Nie znaleziono rezerwacji');
  if (employeeId) {
    const e = scope.one<any>(`SELECT id FROM users WHERE tenant_id = ? AND id = ? AND active = 1`, employeeId);
    if (!e) throw new BookingError('BAD_INPUT', 'Nieznany pracownik');
  }
  scope.run(`UPDATE bookings SET employee_id = ?2, updated_at = ?3 WHERE tenant_id = ?1 AND id = ?4`, employeeId, nowIso(), id);
  scope.audit(userId, 'booking.employee', 'booking', id, { employeeId });
  return { id, employeeId };
}

// ---------- blokady terminów, dni wolne, urlopy ----------
export function addClosure(db: DB, scope: TenantScope, userId: string, c: { date: string; stationId?: string | null; from?: string; to?: string; reason?: string }) {
  if (!isDate(c.date)) throw new BookingError('BAD_INPUT', 'Nieprawidłowa data');
  const start = c.from ? timeToMin(c.from) : 0;
  const end = c.to ? timeToMin(c.to) : 1440;
  if (end <= start) throw new BookingError('BAD_INPUT', 'Koniec blokady musi być po początku');
  const st = c.stationId || null;
  if (st && !scope.stations().some((s) => s.id === st)) throw new BookingError('BAD_INPUT', 'Nieznane stanowisko');
  return tx(db, () => {
    const clash = scope.one<any>(`SELECT number FROM bookings WHERE tenant_id = ? AND date = ? AND status IN ('new','pending','confirmed','arrived','in_progress','ready')
      AND start_min < ? AND ? < end_min AND (? IS NULL OR station_id = ?) LIMIT 1`, c.date, end, start, st, st);
    if (clash) throw new BookingError('SLOT_TAKEN', `W tym czasie jest wizyta ${clash.number}. Najpierw ją przenieś.`);
    const id = uid();
    scope.run(`INSERT INTO closures (tenant_id, id, date, station_id, start_min, end_min, reason) VALUES (?,?,?,?,?,?,?)`, id, c.date, st, start, end, String(c.reason ?? '').slice(0, 120));
    scope.audit(userId, 'closure.add', 'closure', id, c);
    return { id };
  });
}
export function removeClosure(scope: TenantScope, userId: string, id: string) {
  const r = scope.run(`DELETE FROM closures WHERE tenant_id = ? AND id = ?`, id);
  if (!r.changes) throw new BookingError('NOT_FOUND', 'Nie znaleziono blokady');
  scope.audit(userId, 'closure.remove', 'closure', id);
  return { ok: true };
}

// ---------- klient telefoniczny / bez rezerwacji ----------
export function staffCreate(db: DB, scope: TenantScope, userId: string, inp: { date: string; time: string; quote: QuoteInput; customer: CustomerInput; stationId?: string; walkIn?: boolean; now?: Date }) {
  const customer = { ...inp.customer, acceptTerms: true, source: inp.walkIn ? 'bez rezerwacji' : (inp.customer?.source || 'telefon') };
  const r = createBooking(db, scope, { date: inp.date, time: inp.time, quote: inp.quote, customer, stationId: inp.stationId, status: inp.walkIn ? 'arrived' : 'confirmed', now: inp.now, staff: true });
  scope.audit(userId, inp.walkIn ? 'booking.walkin' : 'booking.phone', 'booking', r.id, { number: r.number });
  return r;
}

/** Najbliższy wolny termin dzisiaj (dla klienta bez rezerwacji). */
export function nextFreeToday(scope: TenantScope, quote: QuoteInput, now?: Date) {
  const ln = localNow(now);
  const r = availability(scope, { date: ln.date, quote, now, staff: true });
  return { date: ln.date, starts: r.starts.slice(0, 6).map((s) => ({ time: minToTime(s.start_min), stations: s.stations })) };
}

// ---------- lista rezerwowa ----------
export function addWaitlist(scope: TenantScope, userId: string, w: { name: string; phone: string; service?: string; dateFrom: string; dateTo: string; notes?: string }) {
  const name = String(w.name ?? '').trim().slice(0, 80);
  const phone = String(w.phone ?? '').replace(/[\s-]/g, '');
  if (name.length < 2 || !/^\d{9}$/.test(phone)) throw new BookingError('BAD_INPUT', 'Podaj imię i 9-cyfrowy telefon');
  if (!isDate(w.dateFrom) || !isDate(w.dateTo) || w.dateTo < w.dateFrom) throw new BookingError('BAD_INPUT', 'Podaj zakres dat');
  const id = uid();
  scope.run(`INSERT INTO waitlist (tenant_id, id, name, phone, service_code, date_from, date_to, notes, status, created_at) VALUES (?,?,?,?,?,?,?,?,'waiting',?)`,
    id, name, phone, String(w.service ?? ''), w.dateFrom, w.dateTo, String(w.notes ?? '').slice(0, 300), nowIso());
  scope.audit(userId, 'waitlist.add', 'waitlist', id);
  return { id };
}
export function listWaitlist(scope: TenantScope) {
  return scope.all<any>(`SELECT * FROM waitlist WHERE tenant_id = ? AND status IN ('waiting','notified') ORDER BY date_from, created_at`);
}
/** Osoby z listy rezerwowej, które czekają na termin w danym dniu. */
export function waitlistFor(scope: TenantScope, date: string) {
  return scope.all<any>(`SELECT id, name, phone, service_code, notes, status FROM waitlist WHERE tenant_id = ? AND status = 'waiting' AND ? BETWEEN date_from AND date_to ORDER BY created_at`, date);
}
export function setWaitlistStatus(scope: TenantScope, userId: string, id: string, status: string) {
  if (!['waiting', 'notified', 'booked', 'removed'].includes(status)) throw new BookingError('BAD_INPUT', 'Nieznany status');
  const r = scope.run(`UPDATE waitlist SET status = ?2 WHERE tenant_id = ?1 AND id = ?3`, status, id);
  if (!r.changes) throw new BookingError('NOT_FOUND', 'Nie znaleziono wpisu');
  scope.audit(userId, 'waitlist.status', 'waitlist', id, { status });
  return { id, status };
}
/** Powiadomienie o zwolnionym terminie – w trybie demo tylko zapis, bez wysyłki. */
export function notifyWaitlist(scope: TenantScope, userId: string, id: string, date: string, time: string) {
  const w = scope.one<any>(`SELECT * FROM waitlist WHERE tenant_id = ? AND id = ?`, id);
  if (!w) throw new BookingError('NOT_FOUND', 'Nie znaleziono wpisu');
  const body = `${scope.t.name}: zwolnił się termin ${date} o ${time}. Zadzwoń ${scope.t.phone}, aby go zarezerwować.`;
  const nid = uid();
  scope.run(`INSERT INTO notifications (tenant_id, id, channel, recipient, kind, body, status, cost_gr, waitlist_id, created_at) VALUES (?,?,?,?,?,?,'demo',0,?,?)`,
    nid, 'sms', w.phone, 'waitlist.slot', body, id, nowIso());
  scope.run(`UPDATE waitlist SET status = 'notified' WHERE tenant_id = ? AND id = ?`, id);
  scope.audit(userId, 'waitlist.notify', 'waitlist', id, { date, time, demo: true });
  return { id: nid, body, demo: true };
}

// ---------- pulpit ----------
export function dashboard(scope: TenantScope, now?: Date) {
  const ln = localNow(now);
  const today = ln.date;
  const month = today.slice(0, 7);
  const count = (where: string, ...p: any[]) => scope.one<any>(`SELECT COUNT(*) n FROM bookings WHERE tenant_id = ? AND ${where}`, ...p)!.n as number;
  const sum = (where: string, ...p: any[]) => scope.one<any>(`SELECT COALESCE(SUM(total_gr),0) s FROM bookings WHERE tenant_id = ? AND ${where}`, ...p)!.s as number;
  const stations = scope.stations();
  const h = scope.hours(dowOf(today));
  let freeToday = 0;
  if (h) {
    freeToday = freeStarts({ date: today, hours: h, stations, closures: scope.closures(today), taken: scope.taken(today), durationMin: 45, slotMin: scope.t.slot_minutes, earliestStart: ln.min }).length;
  }
  const minutesOpen = h ? (h.close_min - h.open_min - ((h.break_end ?? 0) - (h.break_start ?? 0))) * stations.length : 0;
  const busy = (scope.one<any>(`SELECT COUNT(*) n FROM booking_slots WHERE tenant_id = ? AND date = ?`, today)!.n as number) * scope.t.slot_minutes;
  const daily = scope.all<any>(`SELECT date, SUM(total_gr) s, COUNT(*) n FROM bookings WHERE tenant_id = ? AND status = 'done' AND date BETWEEN ? AND ? GROUP BY date ORDER BY date`, addDays(today, -29), today);
  return {
    today,
    tiles: {
      todayVisits: count(`date = ? AND status NOT IN ('cancelled','no_show')`, today),
      newRequests: count(`status = 'new'`),
      pending: count(`status = 'pending'`),
      inProgress: count(`date = ? AND status IN ('arrived','in_progress')`, today),
      readyForPickup: count(`date = ? AND status = 'ready'`, today),
      doneToday: count(`date = ? AND status = 'done'`, today),
      freeStartsToday: freeToday,
      occupancyTodayPct: minutesOpen ? Math.min(100, Math.round((busy * 100) / minutesOpen)) : 0,
      revenueToday_gr: sum(`date = ? AND status = 'done'`, today),
      revenueMonth_gr: sum(`substr(date,1,7) = ? AND status = 'done'`, month),
      bookedMonth_gr: sum(`substr(date,1,7) = ? AND status NOT IN ('cancelled','no_show')`, month),
      customers: scope.one<any>(`SELECT COUNT(*) n FROM customers WHERE tenant_id = ?`)!.n,
      waitlist: scope.one<any>(`SELECT COUNT(*) n FROM waitlist WHERE tenant_id = ? AND status = 'waiting'`)!.n,
      fromMarket30: scope.one<any>(`SELECT COUNT(*) n FROM bookings WHERE tenant_id = ? AND source = 'porownywarka' AND created_at >= ?`, addDays(today, -30))!.n,
    },
    daily: Array.from({ length: 30 }, (_, i) => {
      const d = addDays(today, i - 29);
      const r = daily.find((x) => x.date === d);
      return { date: d, revenue_gr: r?.s ?? 0, visits: r?.n ?? 0 };
    }),
    topServices: scope.all<any>(`SELECT service_code, COUNT(*) n FROM bookings WHERE tenant_id = ? AND status = 'done' AND date >= ? GROUP BY service_code ORDER BY n DESC LIMIT 5`, addDays(today, -365)),
  };
}

/** Zgłoszenia do obsłużenia: nowe i oczekujące na potwierdzenie, od dziś. */
export function listRequests(scope: TenantScope, now?: Date) {
  const today = localNow(now).date;
  return scope.all<any>(`SELECT b.id, b.number, b.date, b.start_min, b.end_min, b.status, b.total_gr, b.created_at, b.source, b.notes,
      c.name AS customer, c.phone, v.plate, v.make, v.model, b.quote_json
    FROM bookings b JOIN customers c ON c.id = b.customer_id JOIN vehicles v ON v.id = b.vehicle_id
    WHERE b.tenant_id = ? AND b.status IN ('new','pending') AND b.date >= ? ORDER BY b.created_at DESC LIMIT 200`, today)
    .map(({ quote_json, ...b }) => ({ ...b, time: minToTime(b.start_min), service: JSON.parse(quote_json).lines[0]?.label ?? '' }));
}
