import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { TenantScope } from '../src/tenant.ts';
import { createBooking, cancelByToken, rescheduleByToken, availability, BookingError, setStatus } from '../src/booking.ts';
import { setup, Q, CUST, NOW, TUE } from './helpers.ts';

test('rezerwacja: zapis, numer, cena z serwera, zajęcie stanowisk', () => {
  const { db, a } = setup();
  const r = createBooking(db, a, { date: TUE, time: '8:00', quote: { ...Q }, customer: CUST(1), now: NOW });
  assert.match(r.number, /^AP-2612-0001$/);
  assert.equal(r.quote.total_gr, 22000);
  assert.equal(r.end, '8:45');
  const b2 = createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(2), now: NOW });
  const b3 = createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(3), now: NOW });
  assert.notEqual(r.stationId, b2.stationId);
  assert.notEqual(b2.stationId, b3.stationId);
  assert.throws(() => createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(4), now: NOW }), (e: any) => e instanceof BookingError && e.code === 'SLOT_TAKEN');
  // Godzina, która częściowo nachodzi na zajęte stanowiska, też jest niedostępna.
  assert.throws(() => createBooking(db, a, { date: TUE, time: '8:30', quote: Q, customer: CUST(5), now: NOW }), /zajęty/);
  assert.ok(createBooking(db, a, { date: TUE, time: '9:00', quote: Q, customer: CUST(5), now: NOW }));
  // Ten sam telefon = ten sam klient
  createBooking(db, a, { date: TUE, time: '10:00', quote: Q, customer: CUST(1), now: NOW });
  assert.equal(a.stats().customers, 4);
});

test('podwójna rezerwacja: blokada na poziomie bazy przy dwóch połączeniach', () => {
  const ctx = setup();
  const db2 = openDb(ctx.path);
  const a2 = TenantScope.byId(db2, ctx.a.id)!;
  // Oba połączenia widzą wolne 8:00 na wszystkich 3 stanowiskach.
  const free1 = availability(ctx.a, { date: TUE, quote: Q, now: NOW }).starts[0];
  const free2 = availability(a2, { date: TUE, quote: Q, now: NOW }).starts[0];
  assert.equal(free1.stations.length, 3);
  assert.equal(free2.stations.length, 3);
  // Pierwsze połączenie zapisuje rezerwację na stanowisku 1.
  const r = createBooking(ctx.db, ctx.a, { date: TUE, time: '8:00', quote: Q, customer: CUST(1), stationId: free1.stations[0], now: NOW });
  // Drugie próbuje zająć ten sam kawałek tego samego stanowiska z pominięciem sprawdzenia – baza to odrzuca.
  assert.throws(() => a2.insertSlots('inna-rezerwacja', r.stationId, TUE, [480]), /UNIQUE|PRIMARY/);
  // A normalna ścieżka z drugiego połączenia dostaje inne, wolne stanowisko.
  const r2 = createBooking(db2, a2, { date: TUE, time: '8:00', quote: Q, customer: CUST(2), now: NOW });
  assert.notEqual(r2.stationId, r.stationId);
});

test('podwójna rezerwacja: wskazane zajęte stanowisko jest odrzucane', () => {
  const ctx = setup();
  const db2 = openDb(ctx.path);
  const a2 = TenantScope.byId(db2, ctx.a.id)!;
  const r = createBooking(ctx.db, ctx.a, { date: TUE, time: '8:00', quote: Q, customer: CUST(1), now: NOW });
  assert.throws(() => createBooking(db2, a2, { date: TUE, time: '8:00', quote: Q, customer: CUST(2), stationId: r.stationId, now: NOW }), (e: any) => e.code === 'SLOT_TAKEN');
});

test('link klienta: anulowanie zwalnia termin, zmiana terminu przenosi stanowisko', () => {
  const { db, a } = setup();
  const rs = [1, 2, 3].map((n) => createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(n), now: NOW }));
  assert.equal(availability(a, { date: TUE, quote: Q, now: NOW }).starts[0].start_min, 540); // 8:00 pełne, 8:45->9:00
  const v = cancelByToken(db, a, rs[0].manageToken);
  assert.equal(v.status, 'cancelled');
  assert.equal(availability(a, { date: TUE, quote: Q, now: NOW }).starts[0].start_min, 480);
  assert.throws(() => cancelByToken(db, a, rs[0].manageToken), /nie można/);
  assert.throws(() => cancelByToken(db, a, 'zly-token'), /Nie znaleziono/);
  const moved = rescheduleByToken(db, a, rs[1].manageToken, '2026-12-23', '10:00', NOW);
  assert.equal(moved.time, '10:00');
  assert.equal(moved.date, '2026-12-23');
  assert.equal(a.listBookings('2026-12-23').length, 1);
});

test('dostępność: przeszłość, dziś z wyprzedzeniem, czas przygotowania opon z przechowalni', () => {
  const { a } = setup();
  assert.equal(availability(a, { date: '2026-12-18', quote: Q, now: NOW }).starts.length, 0);
  const mon = new Date('2026-12-21T09:00:00Z'); // 10:00 w Polsce
  const today = availability(a, { date: '2026-12-21', quote: Q, now: mon }).starts;
  assert.equal(today[0].start_min, 630); // 10:00 + 30 min -> 10:30
  const pickup = availability(a, { date: '2026-12-21', quote: { ...Q, service: 'storage_pickup' }, now: mon }).starts;
  assert.equal(pickup[0].start_min, 750); // +120 min -> 12:00, przerwa do 12:30
  assert.equal(availability(a, { date: '2026-12-27', quote: Q, now: NOW }).starts.length, 0); // niedziela zamknięte
});

test('statusy: cykl wizyty i blokada przywracania anulowanej', () => {
  const { db, a } = setup();
  const r = createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(1), now: NOW });
  for (const s of ['confirmed', 'arrived', 'in_progress', 'ready', 'done']) assert.equal(setStatus(db, a, 'u', r.id, s).status, s);
  const r2 = createBooking(db, a, { date: TUE, time: '9:00', quote: Q, customer: CUST(2), now: NOW });
  setStatus(db, a, 'u', r2.id, 'no_show');
  assert.throws(() => setStatus(db, a, 'u', r2.id, 'confirmed'), /zwolniony/);
  assert.throws(() => setStatus(db, a, 'u', r2.id, 'latanie'), /Nieznany/);
});

test('walidacja danych klienta', () => {
  const { db, a } = setup();
  const bad = (c: any) => assert.throws(() => createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: c, now: NOW }), (e: any) => e.code === 'BAD_INPUT');
  bad({ ...CUST(1), phone: '123' });
  bad({ ...CUST(1), plate: '' });
  bad({ ...CUST(1), acceptTerms: false });
  bad({ ...CUST(1), email: 'zly' });
  bad({ ...CUST(1), name: 'J' });
});
