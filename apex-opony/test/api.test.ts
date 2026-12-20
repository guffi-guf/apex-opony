import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { createBooking } from '../src/booking.ts';
import { setup, Q, CUST, NOW, TUE, PW, type Ctx } from './helpers.ts';
import { newTotpSecret, totp } from '../src/security.ts';

let ctx: Ctx, base: string, server: ReturnType<typeof createApp>;
before(async () => {
  ctx = setup();
  server = createApp({ db: ctx.db, now: () => NOW });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function call(method: string, path: string, body?: unknown, sid?: string) {
  const res = await fetch(base + path, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(sid ? { cookie: 'sid=' + sid } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie') ?? '';
  return { status: res.status, json: await res.json() as any, sid: /sid=([^;]+)/.exec(set)?.[1] };
}
const loginAs = async (email: string, totpCode?: string) => (await call('POST', '/api/auth/login', { email, password: PW, totp: totpCode })).sid!;

test('API publiczne: konfiguracja, wycena, wolne godziny, rezerwacja, link klienta', async () => {
  const cfg = await call('GET', '/api/public/apex-opony/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.workshop.name, 'APEX OPONY');
  assert.equal(cfg.json.stations, 3);
  assert.equal(cfg.json.rimSizes[0], 12);
  assert.equal(cfg.json.rimSizes.at(-1), 24);

  const q = await call('POST', '/api/public/apex-opony/quote', Q);
  assert.equal(q.json.total_gr, 22000);
  // Klient nie może podyktować ceny – serwer liczy sam.
  const av = await call('POST', '/api/public/apex-opony/availability', { date: TUE, quote: Q });
  assert.equal(av.json.times[0].time, '8:00');
  assert.equal(av.json.times[0].free, 3);

  const b = await call('POST', '/api/public/apex-opony/bookings', { date: TUE, time: '8:00', quote: Q, customer: { ...CUST(1), total_gr: 1 } });
  assert.equal(b.status, 201);
  assert.equal(b.json.total_gr, 22000);
  assert.ok(b.json.manageToken.length >= 40);
  assert.equal(b.json.stationId, undefined);

  const v = await call('GET', `/api/public/apex-opony/manage/${b.json.manageToken}`);
  assert.equal(v.json.number, b.json.number);
  assert.equal(v.json.workshop.address, 'ul. Testowa 1');
  const c = await call('POST', `/api/public/apex-opony/manage/${b.json.manageToken}/cancel`, {});
  assert.equal(c.json.status, 'cancelled');

  assert.equal((await call('GET', '/api/public/nie-ma-takiego/config')).status, 404);
  assert.equal((await call('POST', '/api/public/apex-opony/quote', { ...Q, rimSize: 99 })).status, 400);
});

test('API: brak wolnych stanowisk = 409', async () => {
  for (let n = 10; n < 13; n++) assert.equal((await call('POST', '/api/public/apex-opony/bookings', { date: '2026-12-23', time: '14:00', quote: Q, customer: CUST(n) })).status, 201);
  const r = await call('POST', '/api/public/apex-opony/bookings', { date: '2026-12-23', time: '14:00', quote: Q, customer: CUST(13) });
  assert.equal(r.status, 409);
  assert.match(r.json.message, /zajęty/);
});

test('izolacja firm: firma B nie widzi ani nie zmieni danych firmy A', async () => {
  const bookingA = createBooking(ctx.db, ctx.a, { date: TUE, time: '15:00', quote: Q, customer: { ...CUST(50), name: 'Tajny Klient A' }, now: NOW });
  const sidB = await loginAs('owner@b.pl');
  const sidA = await loginAs('owner@a.pl');

  const listA = await call('GET', `/api/staff/bookings?date=${TUE}`, undefined, sidA);
  assert.ok(listA.json.bookings.some((x: any) => x.id === bookingA.id));
  const listB = await call('GET', `/api/staff/bookings?date=${TUE}`, undefined, sidB);
  assert.equal(listB.status, 200);
  assert.ok(!listB.json.bookings.some((x: any) => x.id === bookingA.id));

  const custB = await call('GET', '/api/staff/customers?q=Tajny', undefined, sidB);
  assert.equal(custB.json.customers.length, 0);
  const hack = await call('POST', `/api/staff/bookings/${bookingA.id}/status`, { status: 'cancelled' }, sidB);
  assert.equal(hack.status, 404);
  // Link klienta firmy A nie działa pod adresem firmy B.
  assert.equal((await call('GET', `/api/public/oponex/manage/${bookingA.manageToken}`)).status, 404);
  assert.equal(ctx.a.bookingById(bookingA.id).status, 'new');
});

test('logowanie i uprawnienia egzekwowane na serwerze', async () => {
  assert.equal((await call('POST', '/api/auth/login', { email: 'owner@a.pl', password: 'zle-haslo-xx' })).status, 401);
  assert.equal((await call('GET', `/api/staff/bookings?date=${TUE}`)).status, 401);

  const mech = await loginAs('mech@a.pl');
  const r = createBooking(ctx.db, ctx.a, { date: TUE, time: '16:00', quote: Q, customer: CUST(60), now: NOW });
  assert.equal((await call('POST', `/api/staff/bookings/${r.id}/status`, { status: 'in_progress' }, mech)).status, 200);
  assert.equal((await call('POST', `/api/staff/bookings/${r.id}/status`, { status: 'cancelled' }, mech)).status, 403);
  assert.equal((await call('GET', '/api/staff/customers', undefined, mech)).status, 403);

  const rec = await loginAs('rec@a.pl');
  assert.equal((await call('GET', '/api/admin/tenants', undefined, rec)).status, 403);
  const phone = await call('POST', '/api/staff/bookings', { date: '2026-12-24', time: '8:00', quote: Q, customer: CUST(61) }, rec);
  assert.equal(phone.status, 201);

  const admin = await loginAs('admin@t.pl');
  const t = await call('GET', '/api/admin/tenants', undefined, admin);
  assert.equal(t.json.tenants.length, 2);
  assert.equal(typeof t.json.tenants[0].stats.customers, 'number');
  assert.ok(!JSON.stringify(t.json).includes('Tajny Klient'), 'SuperAdmin nie dostaje danych osobowych klientów');
  assert.equal((await call('GET', `/api/staff/bookings?date=${TUE}`, undefined, admin)).status, 403);

  const out = await call('POST', '/api/auth/logout', {}, rec);
  assert.equal(out.status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, rec)).status, 401);
});

test('dwuskładnikowe logowanie właściciela', async () => {
  const secret = newTotpSecret();
  ctx.db.prepare(`UPDATE users SET totp_secret = ? WHERE email = 'owner@a.pl'`).run(secret);
  const noCode = await call('POST', '/api/auth/login', { email: 'owner@a.pl', password: PW });
  assert.equal(noCode.json.error, 'TOTP_REQUIRED');
  assert.equal((await call('POST', '/api/auth/login', { email: 'owner@a.pl', password: PW, totp: '000000' })).status, 401);
  const ok = await call('POST', '/api/auth/login', { email: 'owner@a.pl', password: PW, totp: totp(secret) });
  assert.equal(ok.status, 200);
  ctx.db.prepare(`UPDATE users SET totp_secret = NULL WHERE email = 'owner@a.pl'`).run();
});

test('ochrona żądań: obce źródło i zły format', async () => {
  const res = await fetch(base + '/api/public/apex-opony/quote', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://zly.example' }, body: JSON.stringify(Q) });
  assert.equal(res.status, 403);
  const res2 = await fetch(base + '/api/public/apex-opony/quote', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
  assert.equal(res2.status, 415);
});

test('pliki: film z zakresem bajtów (Safari) i typ MP4', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { setup } = await import('./helpers.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pub-'));
  writeFileSync(join(dir, 'v.mp4'), Buffer.from('0123456789'));
  const app = createApp({ db: setup().db, publicDir: dir });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${(app.address() as any).port}`;
  const full = await fetch(b + '/v.mp4');
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const part = await fetch(b + '/v.mp4', { headers: { range: 'bytes=2-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await part.text(), '2345');
  assert.equal((await fetch(b + '/v.mp4', { headers: { range: 'bytes=20-30' } })).status, 416);
  app.close();
});
