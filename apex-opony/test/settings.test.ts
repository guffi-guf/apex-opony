import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { quote } from '../src/pricing.ts';
import { createBooking, availability } from '../src/booking.ts';
import { getSettings, saveHours, saveWorkshop, savePrices, addStation, updateStation } from '../src/settings.ts';
import { createTenant, updateTenant, listTenants, slugify } from '../src/platform.ts';
import { TenantScope } from '../src/tenant.ts';
import { setup, Q, CUST, NOW, TUE, PW, type Ctx } from './helpers.ts';

test('ustawienia: dane firmy, godziny, stanowiska, cennik działają w wycenie i terminach', () => {
  const { db, a } = setup();
  const s0 = getSettings(a);
  assert.equal(s0.hours.length, 7);
  assert.equal(s0.hours.find((h) => h.dow === 0)!.closed, true);
  saveWorkshop(db, a, 'u', { name: 'APEX OPONY Centrum', city: 'Jastrzębie-Zdrój', address: 'ul. Nowa 5', phone: '32 111 22 33' });
  assert.equal(TenantScope.bySlug(db, 'apex-opony')!.t.name, 'APEX OPONY Centrum');
  assert.throws(() => saveWorkshop(db, a, 'u', { name: 'X', address: 'ul. Nowa 5', phone: '32 111 22 33' }), /nazwę/);
  // wtorek: otwarte 10–14, reszta jak było
  const days = s0.hours.map((h) => h.dow === 2 ? { ...h, open: '10:00', close: '14:00', breakFrom: '', breakTo: '' } : h);
  saveHours(db, a, 'u', days);
  const av = availability(a, { date: TUE, quote: Q, now: NOW });
  assert.equal(av.starts[0].start_min, 600);
  assert.ok(av.starts.every((x) => x.end_min <= 840));
  assert.throws(() => saveHours(db, a, 'u', days.map((d) => ({ ...d, closed: true }))), /przynajmniej jeden dzień/);
  assert.throws(() => saveHours(db, a, 'u', days.map((d) => d.dow === 1 ? { ...d, open: '8:10' } : d)), /co 15 minut/);
  // ceny: zmiana ceny felgi zmienia wycenę
  const before = quote(a.priceBook(), Q).total_gr;
  savePrices(db, a, 'u', { rimPrices: { tire_change: { alloy: { 17: 30000 } } } });
  assert.equal(quote(a.priceBook(), Q).total_gr, 30000);
  assert.notEqual(before, 30000);
  savePrices(db, a, 'u', { surcharges: [{ code: 'runflat', amount_gr: 2000 }], vehicleTypes: [{ code: 'suv', factor_pct: 150, extra_minutes: 10 }] });
  assert.equal(quote(a.priceBook(), { ...Q, options: ['runflat'] }).total_gr, 30000 + 8000);
  assert.equal(quote(a.priceBook(), { ...Q, vehicle: 'suv' }).total_gr, 45000);
  const svc = getSettings(a).services.map((x: any) => x.code === 'mobile' ? { ...x, active: 0 } : x);
  savePrices(db, a, 'u', { services: svc });
  assert.ok(!a.priceBook().services.some((x) => x.code === 'mobile'));
  assert.throws(() => savePrices(db, a, 'u', { services: svc.map((x: any) => ({ ...x, active: 0 })) }), /aktywna usługa/);
  assert.throws(() => savePrices(db, a, 'u', { surcharges: [{ code: 'runflat', amount_gr: -5 }] }), /liczbę/);
  // stanowiska
  addStation(a, 'u', 'Stanowisko SUV');
  assert.equal(a.stations().length, 4);
  const st = a.stations()[0];
  createBooking(db, a, { date: '2026-12-23', time: '9:00', quote: Q, customer: CUST(1), stationId: st.id, now: NOW });
  assert.throws(() => updateStation(a, 'u', st.id, { active: false }), /zaplanowane wizyty/);
  updateStation(a, 'u', a.stations()[3].id, { name: 'SUV i dostawcze', active: false });
  assert.equal(a.stations().length, 3);
});

test('platforma: zakładanie warsztatu, adres, właściciel, zawieszenie', () => {
  const { db, users } = setup();
  assert.equal(slugify('Opony Łódź Bałuty'), 'opony-lodz-baluty');
  const r = createTenant(db, users.admin, { name: 'Gumiś', city: 'Żory', address: 'ul. Testowa 9', phone: '32 444 55 66', ownerEmail: 'szef@gumis.pl', ownerName: 'Jan Gumiś', plan: 'PRO', stations: 2 });
  assert.equal(r.slug, 'gumis-zory');
  assert.equal(r.clientUrl, '/w/gumis-zory');
  assert.ok(r.password.length >= 10);
  const sc = TenantScope.bySlug(db, 'gumis-zory')!;
  assert.equal(sc.stations().length, 2);
  assert.ok(quote(sc.priceBook(), Q).total_gr > 0, 'nowy warsztat ma od razu cennik');
  assert.throws(() => createTenant(db, users.admin, { name: 'Inny', slug: 'gumis-zory', city: 'X', address: 'ul. A 1', phone: '32 444 55 66', ownerEmail: 'a@b.pl', ownerName: 'Ab' }), /już istnieje/);
  assert.throws(() => createTenant(db, users.admin, { name: 'Inny', city: 'X', address: 'ul. A 1', phone: '32 444 55 66', ownerEmail: 'szef@gumis.pl', ownerName: 'Ab' }), /ma już konto/);
  const t = listTenants(db).find((x) => x.slug === 'gumis-zory')!;
  assert.equal(t.owner_email, 'szef@gumis.pl');
  assert.equal(t.stats.customers, 0);
  updateTenant(db, users.admin, t.id, { status: 'suspended' });
  assert.equal(TenantScope.bySlug(db, 'gumis-zory'), null, 'zawieszony warsztat nie przyjmuje rezerwacji');
  assert.throws(() => updateTenant(db, users.admin, t.id, { plan: 'GOLD' }), /abonament/);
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
  let json: any = {}; try { json = await res.json(); } catch {}
  return { status: res.status, json, sid: /sid=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] };
}
const loginAs = async (email: string, pw = PW) => (await call('POST', '/api/auth/login', { email, password: pw })).sid!;

test('API: ustawienia tylko dla właściciela, administrator zakłada warsztat, nowy właściciel zmienia hasło', async () => {
  const owner = await loginAs('owner@a.pl'), rec = await loginAs('rec@a.pl'), admin = await loginAs('admin@t.pl');
  assert.equal((await call('GET', '/api/staff/settings', undefined, rec)).status, 403);
  assert.equal((await call('GET', '/api/staff/settings', undefined, owner)).json.workshop.slug, 'apex-opony');
  assert.equal((await call('GET', '/api/admin/tenants', undefined, owner)).status, 403, 'właściciel nie jest administratorem');
  const c = await call('POST', '/api/admin/tenants', { name: 'Opony Max', city: 'Rybnik', address: 'ul. Długa 1', phone: '32 777 88 99', ownerEmail: 'max@opony.pl', ownerName: 'Max Nowy', stations: 3 }, admin);
  assert.equal(c.status, 201);
  const list = (await call('GET', '/api/admin/tenants', undefined, admin)).json.tenants;
  assert.ok(list.every((t: any) => !('customers' in t) && t.stats), 'tylko liczby, bez list klientów');
  const max = await loginAs('max@opony.pl', c.json.password);
  assert.ok(max);
  assert.equal((await call('POST', '/api/auth/password', { current: 'zle', next: 'NoweHaslo123' }, max)).status, 401);
  assert.equal((await call('POST', '/api/auth/password', { current: c.json.password, next: 'NoweHaslo123' }, max)).status, 200);
  assert.ok(await loginAs('max@opony.pl', 'NoweHaslo123'));
  // strona klienta nowego warsztatu i jego konfiguracja
  assert.equal((await call('GET', '/api/public/opony-max-rybnik/config')).json.workshop.name, 'Opony Max');
  assert.equal((await call('GET', '/api/public/opony-max-rybnik/config')).json.stations, 3);
});
