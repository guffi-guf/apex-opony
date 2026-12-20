// Kwoty trzymamy wyłącznie jako liczby całkowite w groszach (brutto).
// Żadnych floatów w obliczeniach pieniężnych.

export type Grosze = number;

export function assertGrosze(v: number, name = 'kwota'): Grosze {
  if (!Number.isSafeInteger(v)) throw new Error(`${name} musi być liczbą całkowitą w groszach`);
  return v;
}

/** "157" | "157,50" | "157.5" -> 15750 */
export function parsePln(input: string | number): Grosze {
  const s = String(input).trim().replace(/\s/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) throw new Error('Nieprawidłowa kwota: ' + input);
  const neg = s.startsWith('-');
  const [zl, gr = ''] = s.replace('-', '').split('.');
  const v = Number(zl) * 100 + Number((gr + '00').slice(0, 2));
  return neg ? -v : v;
}

export function formatPln(g: Grosze): string {
  const neg = g < 0;
  const a = Math.abs(g);
  const zl = Math.floor(a / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const gr = (a % 100).toString().padStart(2, '0');
  return (neg ? '-' : '') + zl + ',' + gr + ' zł';
}

/** Zaokrąglenie połówkowe w górę dla dodatnich, bez floatów: (a*num)/den */
export function mulDiv(a: Grosze, num: number, den: number): Grosze {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) throw new Error('mulDiv: złe argumenty');
  const p = a * num;
  const q = Math.trunc(p / den);
  const r = p - q * den;
  if (2 * Math.abs(r) >= den) return q + Math.sign(p);
  return q;
}

/** Część VAT zawarta w kwocie brutto (stawka w procentach, np. 23). */
export function vatFromGross(gross: Grosze, ratePct = 23): Grosze {
  return mulDiv(gross, ratePct, 100 + ratePct);
}
