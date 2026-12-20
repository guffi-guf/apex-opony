import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePln, formatPln, mulDiv, vatFromGross } from '../src/money.ts';
import { quote, QuoteError } from '../src/pricing.ts';
import { freeStarts } from '../src/availability.ts';
import { setup, Q } from './helpers.ts';

test('pieniądze: grosze bez floatów', () => {
  assert.equal(parsePln('157,50'), 15750);
  assert.equal(parsePln('0.1'), 10);
  assert.equal(parsePln(220), 22000);
  assert.equal(formatPln(123456789), '1 234 567,89 zł');
  assert.equal(mulDiv(22000, 2, 4), 11000);
  assert.equal(mulDiv(15750, 1, 3), 5250);
  assert.equal(mulDiv(5, 1, 2), 3); // połówka w górę
  assert.equal(vatFromGross(12300), 2300);
  assert.throws(() => parsePln('12,345'));
});

test('wycena: cena podstawowa, typ pojazdu, opcje, dodatki, rabat, czas', () => {
  const { a } = setup();
  const book = a.priceBook();
  const q1 = quote(book, Q);
  assert.equal(q1.total_gr, 22000);
  assert.equal(q1.minutes, 13 + 8 * 4);

  const q2 = quote(book, { ...Q, vehicle: 'suv', options: ['runflat'], extras: ['valves'] });
  // 220 + 20% (44) + runflat 4×15 + wentyle 4×8 = 356 zł
  assert.equal(q2.base_gr, 22000);
  assert.equal(q2.surcharges_gr, 4400 + 6000);
  assert.equal(q2.extras_gr, 3200);
  assert.equal(q2.total_gr, 35600);
  assert.equal(q2.minutes, 45 + 10 + 20 + 8);

  const q3 = quote(book, { ...Q, discountCode: 'zima10', date: '2026-12-22' });
  assert.equal(q3.discount_gr, 2200);
  assert.equal(q3.total_gr, 19800);
  assert.throws(() => quote(book, { ...Q, discountCode: 'ZIMA10', date: '2027-06-01' }), QuoteError);

  const q4 = quote(book, { ...Q, wheels: 2 });
  assert.equal(q4.total_gr, 11000);
  const q5 = quote(book, { service: 'balancing', vehicle: 'car', wheels: 4 });
  assert.equal(q5.total_gr, 6000);
  const q6 = quote(book, { ...Q, discountCode: 'STALY20' });
  assert.equal(q6.total_gr, 20000);
  assert.throws(() => quote(book, { ...Q, rimSize: 30 }), /Brak ceny/);
  assert.throws(() => quote(book, { ...Q, options: ['laser'] }), /Nieznana opcja/);
});

test('wycena: cennik każdej firmy osobno (OPONEX +10%)', () => {
  const { a, b } = setup();
  assert.equal(quote(a.priceBook(), Q).total_gr, 22000);
  assert.equal(quote(b.priceBook(), Q).total_gr, 24200);
});

test('dostępność: godziny, przerwa, stanowiska, blokady', () => {
  const hours = { open_min: 480, close_min: 1020, break_start: 720, break_end: 750 };
  const st = [{ id: 's1', name: '1' }, { id: 's2', name: '2' }];
  const base = { date: '2026-12-22', hours, stations: st, closures: [], taken: new Set<string>(), durationMin: 45, slotMin: 15 };
  const all = freeStarts(base).map((s) => s.start_min);
  assert.equal(all[0], 480);
  assert.ok(all.includes(660));          // 11:00–11:45
  assert.ok(!all.includes(690));         // 11:30–12:15 nachodzi na przerwę
  assert.ok(all.includes(750));          // 12:30
  assert.equal(all.at(-1), 960);         // 16:00–16:45 ostatni
  const taken = new Set(['s1|480', 's1|495', 's1|510']);
  assert.deepEqual(freeStarts({ ...base, taken })[0].stations, ['s2']);
  assert.equal(freeStarts({ ...base, closures: [{ station_id: null, start_min: 0, end_min: 1440 }] }).length, 0);
  assert.deepEqual(freeStarts({ ...base, closures: [{ station_id: 's2', start_min: 0, end_min: 1440 }] })[0].stations, ['s1']);
  assert.equal(freeStarts({ ...base, hours: null }).length, 0);
  assert.equal(freeStarts({ ...base, earliestStart: 600 })[0].start_min, 600);
});
