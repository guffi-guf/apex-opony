import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { createBooking } from '../src/booking.ts';
import { createUser } from '../src/auth.ts';
import { addLocations, intakeSet, moveSet, prepareSet, releaseSet, markPaid, listSets, getSet, locationMap, storageOverview, labels, remindSet, addMonths } from '../src/storage.ts';
import { seedStorage } from '../src/seed.ts';
import { setup, Q, CUST, NOW, TUE, PW, type Ctx } from './helpers.ts';

const SET = (n = 1, extra = {}) => ({ name: 'Anna Magazynowa ' + n, phone: String(700000000 + n), plate: 'SJZ' + (20000 + n), season: 'summer', size: '205/55 R16', brand: 'Michelin', qty: 4, rims: 'alloy', tread: '6,5', dot: '2423', ...extra });

test('przyjęcie: numer, kod QR, pierwsze wolne miejsce, walidacja', () => {
  const { db, a } = setup();
  assert.throws(() => intakeSet(db, a, 'u', SET(1), NOW), /Brak wolnych miejsc/);
  assert.deepEqual(addLocations(a, 'u', { rack: 'a', shelves: 2, positions: 3 }), { rack: 'A', added: 6 });
  assert.equal(addLocations(a, 'u', { rack: 'A', shelves: 2, positions: 3 }).added, 0, 'ponowne dodanie nie dubluje miejsc');
  const s = intakeSet(db, a, 'u', SET(1), NOW);
  assert.equal(s.number, 'AP-PO-0001');
  assert.equal(s.location, 'A-1-1');
  assert.equal(s.size, '205/55 R16');
  assert.equal(s.tread_mm, 6.5);
  assert.equal(s.fee_gr, 10000, 'domyślna opłata z cennika (100 zł)');
  assert.equal(s.paid_until, '2027-06-20');
  assert.ok(s.qr_token.length >= 20);
  assert.equal(s.events[0].kind, 'in');
  assert.equal(intakeSet(db, a, 'u', SET(2), NOW).location, 'A-1-2');
  assert.throws(() => intakeSet(db, a, 'u', SET(3, { size: '205-55-16' }), NOW), /rozmiar/);
  assert.throws(() => intakeSet(db, a, 'u', SET(3, { season: 'x' }), NOW), /sezon/);
  assert.throws(() => intakeSet(db, a, 'u', SET(3, { dot: '23' }), NOW), /DOT/);
  assert.throws(() => intakeSet(db, a, 'u', SET(3, { location: 'Z-9-9' }), NOW), /Nie ma miejsca/);
  assert.throws(() => intakeSet(db, a, 'u', SET(3, { location: 'A-1-1' }), NOW), (e: any) => e.code === 'SLOT_TAKEN');
  // ten sam klient (telefon) – drugi komplet przypięty do tej samej osoby
  const w = intakeSet(db, a, 'u', SET(1, { season: 'winter', plate: '' }), NOW);
  assert.equal(w.customer_id, s.customer_id);
  assert.equal(getSet(a, s.qr_token).others.length, 1);
  // auto innego klienta nie przejdzie na nową osobę
  assert.throws(() => intakeSet(db, a, 'u', SET(9, { plate: 'SJZ20001' }), NOW), /innego klienta/);
});

test('przeniesienie, wyjęcie przed wizytą, wydanie zwalnia miejsce, historia', () => {
  const { db, a } = setup();
  addLocations(a, 'u', { rack: 'B', shelves: 1, positions: 3 });
  const s1 = intakeSet(db, a, 'u', SET(1), NOW);
  const s2 = intakeSet(db, a, 'u', SET(2), NOW);
  assert.throws(() => moveSet(db, a, 'u', s1.id, s2.location), /zajmuje już komplet/);
  assert.equal(moveSet(db, a, 'u', s1.id, 'b-1-3').location, 'B-1-3');
  assert.equal(prepareSet(db, a, 'u', s1.id, true).status, 'prepared');
  assert.throws(() => intakeSet(db, a, 'u', SET(3, { location: 'B-1-3' }), NOW), /zajmuje/, 'przygotowany komplet nadal trzyma miejsce');
  const r = releaseSet(db, a, 'u', s1.id, 'wydano');
  assert.equal(r.status, 'released');
  assert.ok(r.released_at);
  assert.deepEqual(r.events.map((e: any) => e.kind), ['out', 'prepare', 'move', 'in']);
  assert.throws(() => moveSet(db, a, 'u', s1.id, 'B-1-1'), /już wydany/);
  assert.equal(intakeSet(db, a, 'u', SET(3, { location: 'B-1-3' }), NOW).location, 'B-1-3', 'miejsce po wydaniu jest wolne');
  const map = locationMap(a);
  assert.deepEqual([map.total, map.used, map.free], [3, 2, 1]);
  assert.equal(listSets(a).length, 2);
  assert.equal(listSets(a, { status: 'released' }).length, 1);
  assert.equal(listSets(a, { q: 'sjz 20002' }).length, 1, 'szukanie po rejestracji ze spacją');
  assert.equal(listSets(a, { q: 'B-1-3' })[0].location, 'B-1-3', 'szukanie po miejscu');
});

test('opłaty, przypomnienia (demo), pulpit z kompletami do przygotowania, etykiety bez telefonu', () => {
  const { db, a } = setup();
  addLocations(a, 'u', { rack: 'A', shelves: 2, positions: 2 });
  const s = intakeSet(db, a, 'u', { ...SET(1), months: 1 }, NOW);
  assert.equal(s.paid, 0);
  assert.equal(markPaid(a, 'u', s.id, 6).paid_until, '2027-06-20');
  const n = remindSet(a, 'u', s.id);
  assert.equal(n.demo, true);
  assert.match(n.body, /AP-PO-0001/);
  assert.equal(a.one<any>(`SELECT status FROM notifications WHERE tenant_id = ? AND id = ?`, n.id).status, 'demo');
  // wizyta "odbiór z przechowalni" tego samego klienta → komplet na liście do przygotowania
  createBooking(db, a, { date: TUE, time: '9:00', quote: { ...Q, service: 'storage_pickup' }, customer: { ...CUST(5), phone: '700000001', plate: 'SJZ20001' }, now: NOW });
  const ov = storageOverview(a, NOW);
  assert.equal(ov.toPrepare.length, 1);
  assert.equal(ov.toPrepare[0].sets[0].number, 'AP-PO-0001');
  assert.equal(ov.stored, 1);
  const l = labels(a, []);
  assert.equal(l.length, 1);
  assert.equal(l[0].surname, '5', 'nazwisko z ostatnich danych klienta');
  assert.ok(!('phone' in l[0]) && !('customer' in l[0]));
  assert.equal(addMonths('2026-08-31', 6), '2027-02-28');
});

test('dane demo przechowalni: tworzą się raz i nie dublują', () => {
  const { db, a } = setup();
  for (let i = 1; i <= 12; i++) createBooking(db, a, { date: i <= 6 ? TUE : '2026-12-23', time: `${[8, 9, 10, 13, 14, 15][i % 6]}:00`, quote: Q, customer: CUST(i), now: NOW });
  createUser(db, { tenant_id: a.id, email: 'mag@a.pl', name: 'Magazynier', role: 'storekeeper', password: PW });
  const first = seedStorage(db, { today: '2026-12-20' });
  assert.ok(first.includes('apex-opony'));
  const n = a.one<any>(`SELECT COUNT(*) n FROM tire_sets WHERE tenant_id = ?`)!.n;
  assert.ok(n >= 12);
  assert.deepEqual(seedStorage(db, { today: '2026-12-20' }), []);
  assert.equal(a.one<any>(`SELECT COUNT(*) n FROM tire_sets WHERE tenant_id = ?`)!.n, n);
});

let ctx: Ctx, base: string, server: ReturnType<typeof createApp>;
before(async () => {
  ctx = setup();
  createUser(ctx.db, { tenant_id: ctx.a.id, email: 'mag@a.pl', name: 'Magazynier', role: 'storekeeper', password: PW });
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

test('API przechowalni: role, kod QR, izolacja firm', async () => {
  const owner = await loginAs('owner@a.pl');
  const mag = await loginAs('mag@a.pl');
  const mech = await loginAs('mech@a.pl');
  const ownerB = await loginAs('owner@b.pl');
  assert.equal((await call('GET', '/api/staff/storage')).status, 401);
  assert.equal((await call('POST', '/api/staff/storage/locations', { rack: 'A', shelves: 2, positions: 4 }, mag)).status, 403, 'magazynier nie zmienia układu regałów');
  assert.equal((await call('POST', '/api/staff/storage/locations', { rack: 'A', shelves: 2, positions: 4 }, owner)).status, 201);
  const c = await call('POST', '/api/staff/storage/sets', SET(1), mag);
  assert.equal(c.status, 201);
  const token = c.json.qr_token;
  assert.equal((await call('GET', '/api/staff/storage/sets/' + token, undefined, mech)).json.number, 'AP-PO-0001', 'mechanik widzi kartę po zeskanowaniu');
  assert.equal((await call('POST', `/api/staff/storage/sets/${c.json.id}/move`, { to: 'A-2-4' }, mech)).status, 403, 'mechanik nie przenosi');
  assert.equal((await call('POST', `/api/staff/storage/sets/${c.json.id}/move`, { to: 'A-2-4' }, mag)).json.location, 'A-2-4');
  assert.equal((await call('GET', '/api/staff/storage/sets/' + token, undefined, ownerB)).status, 404, 'inna firma nie widzi kompletu');
  assert.equal((await call('GET', '/api/staff/storage/sets?q=anna', undefined, ownerB)).json.sets.length, 0);
  assert.equal((await call('GET', '/api/staff/storage/map', undefined, mag)).json.used, 1);
  assert.equal((await call('POST', `/api/staff/storage/sets/${c.json.id}/release`, { note: 'x' }, mag)).json.status, 'released');
  assert.equal((await call('GET', '/api/staff/storage/labels', undefined, mag)).json.labels.length, 0);
});
