import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { createBooking } from '../src/booking.ts';
import { moveBooking, addClosure, dashboard, staffCreate, calendarRange } from '../src/calendar.ts';
import { setup, Q, CUST, NOW, TUE, PW, type Ctx } from './helpers.ts';

test('przenoszenie: inna godzina, stanowisko i dzień; kolizje i godziny otwarcia', () => {
  const { db, a } = setup();
  const [s1, s2] = a.stations();
  const r1 = createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(1), stationId: s1.id, now: NOW });
  const r2 = createBooking(db, a, { date: TUE, time: '10:00', quote: Q, customer: CUST(2), stationId: s2.id, now: NOW });
  const m = moveBooking(db, a, 'u', r1.id, { date: TUE, time: '10:00', stationId: s1.id });
  assert.equal(m.time, '10:00');
  assert.throws(() => moveBooking(db, a, 'u', r1.id, { date: TUE, time: '10:15', stationId: s2.id }), (e: any) => e.code === 'SLOT_TAKEN');
  assert.throws(() => moveBooking(db, a, 'u', r1.id, { date: TUE, time: '16:30', stationId: s1.id }), /godzinach/);
  assert.throws(() => moveBooking(db, a, 'u', r1.id, { date: '2026-12-27', time: '10:00', stationId: s1.id }), /zamknięty/);
  assert.throws(() => moveBooking(db, a, 'u', r1.id, { date: TUE, time: '10:10', stationId: s1.id }), /co 15/);
  const d = moveBooking(db, a, 'u', r2.id, { date: '2026-12-23', time: '9:00', stationId: s1.id });
  assert.equal(d.freed.date, TUE);
  // poprzednie miejsce jest wolne
  assert.ok(moveBooking(db, a, 'u', r1.id, { date: TUE, time: '10:00', stationId: s2.id }));
  assert.equal(calendarRange(a, TUE, '2026-12-23').bookings.length, 2);
});

test('blokady: blokują dostępność, nie mogą przykryć wizyty', () => {
  const { db, a } = setup();
  const [s1] = a.stations();
  createBooking(db, a, { date: TUE, time: '8:00', quote: Q, customer: CUST(1), stationId: s1.id, now: NOW });
  assert.throws(() => addClosure(db, a, 'u', { date: TUE, stationId: s1.id, from: '8:00', to: '9:00' }), /Najpierw ją przenieś/);
  addClosure(db, a, 'u', { date: '2026-12-23', reason: 'Inwentaryzacja' });
  assert.throws(() => createBooking(db, a, { date: '2026-12-23', time: '9:00', quote: Q, customer: CUST(2), now: NOW }), /zajęty/);
  assert.equal(calendarRange(a, '2026-12-23', '2026-12-23').closures[0].reason, 'Inwentaryzacja');
});

test('klient bez rezerwacji: od zaraz, status "przyjechał"', () => {
  const { db, a } = setup();
  const mon10 = new Date('2026-12-21T09:00:00Z'); // 10:00 w Polsce
  const r = staffCreate(db, a, 'u', { date: '2026-12-21', time: '10:00', quote: Q, customer: { ...CUST(9), acceptTerms: false } as any, walkIn: true, now: mon10 });
  assert.equal(a.bookingById(r.id).status, 'arrived');
  assert.equal(a.bookingById(r.id).source, 'bez rezerwacji');
});

test('pulpit: kafelki i przychód tylko z zakończonych wizyt', () => {
  const { db, a } = setup();
  const mon = new Date('2026-12-21T06:00:00Z');
  const r = createBooking(db, a, { date: '2026-12-21', time: '9:00', quote: Q, customer: CUST(1), now: mon });
  createBooking(db, a, { date: '2026-12-21', time: '10:00', quote: Q, customer: CUST(2), now: mon });
  a.updateBooking(r.id, { status: 'done' });
  const d = dashboard(a, new Date('2026-12-21T10:00:00Z'));
  assert.equal(d.tiles.todayVisits, 2);
  assert.equal(d.tiles.doneToday, 1);
  assert.equal(d.tiles.revenueToday_gr, 22000);
  assert.equal(d.tiles.bookedMonth_gr, 44000);
  assert.equal(d.daily.length, 30);
  assert.ok(d.tiles.occupancyTodayPct > 0);
});

let ctx: Ctx, base: string, server: ReturnType<typeof createApp>;
before(async () => {
  ctx = setup();
  server = createApp({ db: ctx.db, now: () => NOW });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
async function call(method: string, path: string, body?: unknown, sid?: string) {
  const res = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(sid ? { cookie: 'sid=' + sid } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json() as any, sid: /sid=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] };
}
const loginAs = async (email: string) => (await call('POST', '/api/auth/login', { email, password: PW })).sid!;

test('API kalendarza: zakres, przenoszenie, pracownik, lista rezerwowa, uprawnienia, izolacja', async () => {
  const rec = await loginAs('rec@a.pl');
  const mech = await loginAs('mech@a.pl');
  const ownerB = await loginAs('owner@b.pl');
  const me = await call('GET', '/api/auth/me', undefined, rec);
  assert.equal(me.json.workshop.slug, 'apex-opony');

  const nb = await call('POST', '/api/staff/bookings', { date: TUE, time: '11:00', quote: Q, customer: CUST(1) }, rec);
  assert.equal(nb.status, 201);
  const cal = await call('GET', `/api/staff/calendar?from=${TUE}&to=${TUE}`, undefined, rec);
  assert.equal(cal.json.bookings.length, 1);
  assert.equal(cal.json.stations.length, 3);
  assert.equal(cal.json.bookings[0].customer, 'Jan Testowy 1');

  const st2 = cal.json.stations[1].id;
  const mv = await call('POST', `/api/staff/bookings/${nb.json.id}/move`, { date: TUE, time: '13:00', stationId: st2 }, rec);
  assert.equal(mv.status, 200);
  assert.equal(mv.json.time, '13:00');
  assert.equal((await call('POST', `/api/staff/bookings/${nb.json.id}/move`, { date: TUE, time: '9:00', stationId: st2 }, mech)).status, 403);

  const emp = cal.json.employees.find((e: any) => e.role === 'mechanic');
  assert.equal((await call('POST', `/api/staff/bookings/${nb.json.id}/employee`, { employeeId: emp.id }, rec)).status, 200);
  const ownerBUser = ctx.db.prepare(`SELECT id FROM users WHERE email='owner@b.pl'`).get() as any;
  assert.equal((await call('POST', `/api/staff/bookings/${nb.json.id}/employee`, { employeeId: ownerBUser.id }, rec)).status, 400);

  const w = await call('POST', '/api/staff/waitlist', { name: 'Czekający Klient', phone: '600111222', dateFrom: TUE, dateTo: '2026-12-31' }, rec);
  assert.equal(w.status, 201);
  const cancel = await call('POST', `/api/staff/bookings/${nb.json.id}/status`, { status: 'cancelled' }, rec);
  assert.equal(cancel.json.waitlist.length, 1);
  const n = await call('POST', `/api/staff/waitlist/${w.json.id}/notify`, { date: TUE, time: '13:00' }, rec);
  assert.equal(n.json.demo, true);
  assert.match(n.json.body, /zwolnił się termin/);
  assert.equal((await call('GET', '/api/staff/waitlist', undefined, rec)).json.waitlist[0].status, 'notified');

  // Firma B nie widzi listy rezerwowej, wizyt ani nie przeniesie wizyty firmy A
  assert.equal((await call('GET', '/api/staff/waitlist', undefined, ownerB)).json.waitlist.length, 0);
  assert.equal((await call('GET', `/api/staff/calendar?from=${TUE}&to=${TUE}`, undefined, ownerB)).json.bookings.length, 0);
  const b2 = createBooking(ctx.db, ctx.a, { date: TUE, time: '15:00', quote: Q, customer: CUST(7), now: NOW });
  const stB = (await call('GET', `/api/staff/calendar?from=${TUE}&to=${TUE}`, undefined, ownerB)).json.stations[0].id;
  assert.equal((await call('POST', `/api/staff/bookings/${b2.id}/move`, { date: TUE, time: '9:00', stationId: stB }, ownerB)).status, 404);
  assert.equal((await call('POST', `/api/staff/waitlist/${w.json.id}/notify`, { date: TUE, time: '9:00' }, ownerB)).status, 404);

  const cl = await call('POST', '/api/staff/closures', { date: '2026-12-24', from: '13:00', to: '17:00', reason: 'Wigilia' }, rec);
  assert.equal(cl.status, 201);
  assert.equal((await call('DELETE', `/api/staff/closures/${cl.json.id}`, undefined, ownerB)).status, 404);
  assert.equal((await call('DELETE', `/api/staff/closures/${cl.json.id}`, undefined, rec)).status, 200);

  const dash = await call('GET', '/api/staff/dashboard', undefined, mech);
  assert.equal(dash.status, 200);
  assert.equal(typeof dash.json.tiles.customers, 'number');
  assert.equal((await call('GET', `/api/staff/calendar?from=2026-01-01&to=2026-12-31`, undefined, rec)).status, 400);
});
