import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marketSearch, marketWorkshops, distanceKm } from '../src/market.ts';
import { saveWorkshop } from '../src/settings.ts';
import { createBooking } from '../src/booking.ts';
import { dashboard } from '../src/calendar.ts';
import { seedMarket } from '../src/seed.ts';
import { updateTenant } from '../src/platform.ts';
import { setup, Q, CUST, NOW, TUE } from './helpers.ts';

test('odległość: Jastrzębie – Rybnik ok. 16 km', () => {
  const km = distanceKm({ lat: 49.9566, lng: 18.5845 }, { lat: 50.0971, lng: 18.5418 });
  assert.ok(km > 14 && km < 18, String(km));
});

test('porównywarka: tylko warsztaty, które się zgodziły; cena z ich cennika, najbliższy termin, sortowanie po odległości', () => {
  const { db, a, b, users } = setup();
  assert.equal(marketWorkshops(db).length, 0, 'bez zgody nikt nie jest widoczny');
  assert.throws(() => saveWorkshop(db, a, 'u', { name: a.t.name, address: 'ul. Testowa 1', phone: '32 000 00 00', listed: true }), /położenie/);
  saveWorkshop(db, a, 'u', { name: a.t.name, address: 'ul. Testowa 1', phone: '32 000 00 00', listed: true, lat: '49,9566', lng: '18.5845' });
  saveWorkshop(db, b, 'u', { name: b.t.name, address: 'ul. Inna 2', phone: '32 111 11 11', listed: true, lat: 50.0971, lng: 18.5418 });
  const r = marketSearch(db, { lat: 49.96, lng: 18.58, quote: Q }, NOW);
  assert.deepEqual(r.results.map((x) => x.slug), ['apex-opony', 'oponex']);
  const [ra, rb] = r.results;
  assert.ok(ra.km! < 2 && rb.km! > 10);
  assert.ok(rb.price!.total_gr > ra.price!.total_gr, 'OPONEX ma ceny +10%');
  assert.deepEqual(ra.first, { date: '2026-12-21', time: '8:00' }, 'najbliższy wolny termin (niedziela zamknięte)');
  assert.ok(!('customers' in ra) && !('bookings' in ra));
  // zasięg
  assert.equal(marketSearch(db, { lat: 52.23, lng: 21.01, quote: Q }, NOW).results.length, 0, 'z Warszawy nic w promieniu 100 km');
  // zawieszony znika
  updateTenant(db, users.admin, b.id, { status: 'suspended' });
  assert.equal(marketSearch(db, { lat: 49.96, lng: 18.58, quote: Q }, NOW).results.length, 1);
});

test('statystyka warsztatu: wizyty z porównywarki; dane demo porównywarki tworzą się raz', () => {
  const { db, a } = setup();
  createBooking(db, a, { date: TUE, time: '9:00', quote: Q, customer: { ...CUST(1), source: 'porownywarka' }, now: NOW });
  createBooking(db, a, { date: TUE, time: '10:00', quote: Q, customer: CUST(2), now: NOW });
  assert.equal(dashboard(a, NOW).tiles.fromMarket30, 1);
  const first = seedMarket(db, { today: '2026-12-20' });
  assert.ok(first.includes('guma-serwis-zory') && first.includes('apex-opony'));
  assert.deepEqual(seedMarket(db, { today: '2026-12-20' }), []);
  assert.equal(marketWorkshops(db).length, 4, 'APEX + 3 demo (OPONEX w testach ma inny adres)');
});
