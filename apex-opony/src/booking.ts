import type { DB } from './db.ts';
import { tx, nowIso } from './db.ts';
import { TenantScope } from './tenant.ts';
import { quote, type QuoteInput, type Quote } from './pricing.ts';
import { freeStarts, slotsOf, roundUp, dowOf, isDate, timeToMin, minToTime, type FreeStart } from './availability.ts';
import { uid, randomToken, sha256 } from './security.ts';

export class BookingError extends Error {
  code: string;
  constructor(code: string, msg: string) { super(msg); this.code = code; }
}

const TZ = 'Europe/Warsaw';
/** Lokalna data i minuta w strefie warsztatu. */
export function localNow(now = new Date()): { date: string; min: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}

export interface AvailabilityQuery { date: string; quote: QuoteInput; now?: Date; ignoreBooking?: string; staff?: boolean }

export function availability(scope: TenantScope, q: AvailabilityQuery): { quote: Quote; starts: FreeStart[] } {
  if (!isDate(q.date)) throw new BookingError('BAD_DATE', 'Nieprawidłowa data');
  const qt = quote(scope.priceBook(), { ...q.quote, date: q.date });
  const ln = localNow(q.now);
  if (q.date < ln.date) return { quote: qt, starts: [] };
  // Odbiór opon z przechowalni wymaga czasu na przygotowanie kompletu.
  // Pracownik może wpisać klienta od zaraz; klient online – z 30-min wyprzedzeniem.
  const lead = qt.storage_pickup ? scope.t.storage_prep_minutes : q.staff ? 0 : 30;
  let earliest: number | null = null;
  if (q.date === ln.date) earliest = ln.min + lead;
  else if (qt.storage_pickup) {
    const days = Math.round((Date.parse(q.date) - Date.parse(ln.date)) / 86_400_000);
    if (days === 1 && ln.min + lead > 24 * 60) earliest = ln.min + lead - 24 * 60;
  }
  const starts = freeStarts({
    date: q.date, hours: scope.hours(dowOf(q.date)), stations: scope.stations(),
    closures: scope.closures(q.date), taken: scope.taken(q.date, q.ignoreBooking),
    durationMin: qt.minutes, slotMin: scope.t.slot_minutes, earliestStart: earliest, stepMin: q.staff ? scope.t.slot_minutes : 30,
  });
  return { quote: qt, starts };
}

export interface CustomerInput {
  name: string; phone: string; email?: string; plate: string; make?: string; model?: string;
  notes?: string; acceptTerms: boolean; marketingConsent?: boolean; source?: string;
}
export interface CreateBookingInput { date: string; time: string; quote: QuoteInput; customer: CustomerInput; stationId?: string; status?: string; now?: Date; staff?: boolean }

const clean = (s: unknown, max: number) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

export function validateCustomer(c: CustomerInput) {
  const name = clean(c?.name, 80);
  const phone = clean(c?.phone, 20).replace(/[\s-]/g, '');
  const email = clean(c?.email, 120).toLowerCase();
  const plate = clean(c?.plate, 12).toUpperCase().replace(/\s+/g, ' ');
  if (name.length < 2) throw new BookingError('BAD_INPUT', 'Podaj imię i nazwisko');
  if (!/^(\+48)?\d{9}$/.test(phone)) throw new BookingError('BAD_INPUT', 'Podaj numer telefonu (9 cyfr)');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BookingError('BAD_INPUT', 'Nieprawidłowy e-mail');
  if (!/^[A-Z0-9 ]{4,12}$/.test(plate)) throw new BookingError('BAD_INPUT', 'Podaj numer rejestracyjny');
  if (c.acceptTerms !== true) throw new BookingError('BAD_INPUT', 'Wymagana jest akceptacja regulaminu i zasad przetwarzania danych');
  return { name, phone: phone.replace(/^\+48/, ''), email, plate, make: clean(c.make, 40), model: clean(c.model, 40), notes: clean(c.notes, 500), marketing: c.marketingConsent === true ? 1 : 0, source: clean(c.source || 'strona', 30) };
}

/**
 * Tworzy rezerwację w jednej transakcji: ponowna wycena po stronie serwera,
 * sprawdzenie dostępności i zajęcie kawałków czasu stanowiska. Jeśli w tym samym
 * momencie ktoś zajął termin, klucz główny booking_slots zatrzyma drugi zapis.
 */
export function createBooking(db: DB, scope: TenantScope, inp: CreateBookingInput) {
  const c = validateCustomer(inp.customer);
  const start = (() => { try { return timeToMin(inp.time); } catch { throw new BookingError('BAD_INPUT', 'Nieprawidłowa godzina'); } })();
  const token = randomToken();
  try {
    return tx(db, () => {
      const { quote: qt, starts } = availability(scope, { date: inp.date, quote: inp.quote, now: inp.now, staff: inp.staff });
      const slot = starts.find((s) => s.start_min === start);
      if (!slot) throw new BookingError('SLOT_TAKEN', 'Ten termin jest już zajęty. Wybierz inną godzinę.');
      const stationId = inp.stationId ? slot.stations.find((x) => x === inp.stationId) : slot.stations[0];
      if (!stationId) throw new BookingError('SLOT_TAKEN', 'Wybrane stanowisko jest zajęte o tej godzinie.');
      const customerId = scope.upsertCustomer({ id: uid(), name: c.name, phone: c.phone, email: c.email, marketing_consent: c.marketing, source: c.source });
      const vehicleId = scope.upsertVehicle({ id: uid(), customer_id: customerId, plate: c.plate, make: c.make, model: c.model, type: qt.input.vehicle });
      const id = uid();
      const number = scope.nextNumber(inp.date.slice(2, 4) + inp.date.slice(5, 7));
      const dur = roundUp(qt.minutes, scope.t.slot_minutes);
      scope.insertBooking({
        id, number, customer_id: customerId, vehicle_id: vehicleId, station_id: stationId, date: inp.date,
        start_min: start, end_min: start + dur, status: inp.status ?? 'new', service_code: qt.input.service,
        quote_json: JSON.stringify(qt), total_gr: qt.total_gr, manage_token_hash: sha256(token),
        source: c.source, notes: c.notes, created_at: nowIso(),
      });
      scope.insertSlots(id, stationId, inp.date, slotsOf(start, dur, scope.t.slot_minutes));
      scope.audit(null, 'booking.create', 'booking', id, { number, date: inp.date, time: inp.time });
      return { id, number, manageToken: token, date: inp.date, time: minToTime(start), end: minToTime(start + dur), stationId, quote: qt };
    });
  } catch (e: any) {
    if (e instanceof BookingError) throw e;
    if (/UNIQUE|PRIMARY KEY/i.test(String(e?.message))) throw new BookingError('SLOT_TAKEN', 'Ten termin został właśnie zajęty. Wybierz inną godzinę.');
    throw e;
  }
}

const ACTIVE = new Set(['new', 'pending', 'confirmed', 'arrived', 'in_progress', 'ready']);

export function publicBookingView(scope: TenantScope, b: any) {
  const q = JSON.parse(b.quote_json) as Quote;
  return {
    number: b.number, date: b.date, time: minToTime(b.start_min), end: minToTime(b.end_min), status: b.status,
    total_gr: b.total_gr, lines: q.lines, minutes: q.minutes,
    workshop: { name: scope.t.name, address: scope.t.address, city: scope.t.city, phone: scope.t.phone },
    canChange: ACTIVE.has(b.status),
  };
}

export function cancelByToken(db: DB, scope: TenantScope, token: string) {
  return tx(db, () => {
    const b = scope.bookingByTokenHash(sha256(token));
    if (!b) throw new BookingError('NOT_FOUND', 'Nie znaleziono rezerwacji');
    if (!ACTIVE.has(b.status)) throw new BookingError('BAD_STATE', 'Tej rezerwacji nie można już anulować');
    scope.updateBooking(b.id, { status: 'cancelled' });
    scope.deleteSlots(b.id);
    scope.audit(null, 'booking.cancel', 'booking', b.id, { by: 'client' });
    return publicBookingView(scope, scope.bookingById(b.id));
  });
}

export function rescheduleByToken(db: DB, scope: TenantScope, token: string, date: string, time: string, now?: Date) {
  try {
    return tx(db, () => {
      const b = scope.bookingByTokenHash(sha256(token));
      if (!b) throw new BookingError('NOT_FOUND', 'Nie znaleziono rezerwacji');
      if (!ACTIVE.has(b.status)) throw new BookingError('BAD_STATE', 'Tej rezerwacji nie można już zmienić');
      const q = JSON.parse(b.quote_json) as Quote;
      const start = timeToMin(time);
      const { starts } = availability(scope, { date, quote: { ...q.input, discountCode: undefined }, now, ignoreBooking: b.id });
      const slot = starts.find((s) => s.start_min === start);
      if (!slot) throw new BookingError('SLOT_TAKEN', 'Ten termin jest zajęty');
      const st = slot.stations.includes(b.station_id) ? b.station_id : slot.stations[0];
      const dur = b.end_min - b.start_min;
      scope.deleteSlots(b.id);
      scope.insertSlots(b.id, st, date, slotsOf(start, dur, scope.t.slot_minutes));
      scope.updateBooking(b.id, { date, start_min: start, end_min: start + dur, station_id: st });
      scope.audit(null, 'booking.reschedule', 'booking', b.id, { from: [b.date, b.start_min], to: [date, start] });
      return publicBookingView(scope, scope.bookingById(b.id));
    });
  } catch (e: any) {
    if (e instanceof BookingError) throw e;
    if (/UNIQUE|PRIMARY KEY/i.test(String(e?.message))) throw new BookingError('SLOT_TAKEN', 'Ten termin został właśnie zajęty');
    throw e;
  }
}

export const STAFF_STATUSES = ['new', 'pending', 'confirmed', 'arrived', 'in_progress', 'ready', 'done', 'cancelled', 'no_show'];

export function setStatus(db: DB, scope: TenantScope, userId: string, id: string, status: string) {
  if (!STAFF_STATUSES.includes(status)) throw new BookingError('BAD_INPUT', 'Nieznany status');
  return tx(db, () => {
    const b = scope.bookingById(id);
    if (!b) throw new BookingError('NOT_FOUND', 'Nie znaleziono rezerwacji');
    if (!ACTIVE.has(b.status) && ACTIVE.has(status)) throw new BookingError('BAD_STATE', 'Termin tej wizyty został zwolniony. Utwórz nową rezerwację.');
    scope.updateBooking(id, { status });
    if (status === 'cancelled' || status === 'no_show') scope.deleteSlots(id);
    scope.audit(userId, 'booking.status', 'booking', id, { from: b.status, to: status });
    return scope.bookingById(id);
  });
}
