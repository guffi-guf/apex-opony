import { mulDiv, vatFromGross, type Grosze } from './money.ts';

export type Rim = 'steel' | 'alloy';

export interface ServiceDef {
  code: string; name: string;
  pricing: 'rim' | 'per_wheel' | 'flat';
  flat_price_gr: number; per_wheel_price_gr: number;
  base_minutes: number; per_wheel_minutes: number;
  storage_pickup: number;
}
export interface RimPrice { service_code: string; rim: Rim; size: number; price_set_gr: number }
export interface VehicleType { code: string; label: string; factor_pct: number; extra_minutes: number }
export interface Surcharge { code: string; label: string; amount_gr: number; per_wheel: number; minutes: number; kind: 'option' | 'extra' }
export interface Discount { code: string; kind: 'pct' | 'amount'; value: number; valid_from: string | null; valid_to: string | null; active: number }

export interface PriceBook {
  services: ServiceDef[];
  rimPrices: RimPrice[];
  vehicleTypes: VehicleType[];
  surcharges: Surcharge[];
  discounts: Discount[];
}

export interface QuoteInput {
  service: string;
  vehicle: string;
  rimSize?: number;
  rim?: Rim;
  wheels?: number;
  options?: string[]; // runflat, tpms, lowprofile
  extras?: string[];  // np. wentyle, mycie kół
  discountCode?: string;
  date?: string;      // do sprawdzenia ważności rabatu
}

export interface QuoteLine { code: string; label: string; amount_gr: Grosze; minutes: number }
export interface Quote {
  input: Required<Omit<QuoteInput, 'discountCode' | 'date'>> & { discountCode: string | null };
  lines: QuoteLine[];
  base_gr: Grosze; surcharges_gr: Grosze; extras_gr: Grosze; discount_gr: Grosze;
  total_gr: Grosze; vat_gr: Grosze; minutes: number;
  storage_pickup: boolean;
}

export class QuoteError extends Error {}

const RIM_LABEL: Record<Rim, string> = { steel: 'stal', alloy: 'alu' };

/**
 * Wycena liczona zawsze po stronie serwera, w groszach brutto.
 * Ceny w cenniku "za komplet" dotyczą 4 kół; przy innej liczbie kół – proporcjonalnie.
 */
export function quote(book: PriceBook, inp: QuoteInput): Quote {
  const svc = book.services.find((s) => s.code === inp.service);
  if (!svc) throw new QuoteError('Nieznana usługa');
  const veh = book.vehicleTypes.find((v) => v.code === inp.vehicle);
  if (!veh) throw new QuoteError('Nieznany rodzaj pojazdu');
  const wheels = inp.wheels ?? 4;
  if (!Number.isInteger(wheels) || wheels < 1 || wheels > 6) throw new QuoteError('Liczba kół musi być od 1 do 6');
  const rim: Rim = inp.rim ?? 'steel';
  if (rim !== 'steel' && rim !== 'alloy') throw new QuoteError('Rodzaj felgi: stal lub alu');
  const size = inp.rimSize ?? 16;
  const options = [...new Set(inp.options ?? [])];
  const extras = [...new Set(inp.extras ?? [])];

  const lines: QuoteLine[] = [];
  let base: Grosze;
  let minutes = svc.base_minutes + svc.per_wheel_minutes * wheels;

  if (svc.pricing === 'rim') {
    if (!Number.isInteger(size)) throw new QuoteError('Rozmiar felgi musi być liczbą całkowitą');
    const p = book.rimPrices.find((r) => r.service_code === svc.code && r.rim === rim && r.size === size);
    if (!p) throw new QuoteError(`Brak ceny dla felgi ${RIM_LABEL[rim]} ${size}″`);
    base = mulDiv(p.price_set_gr, wheels, 4);
    lines.push({ code: svc.code, label: `${svc.name} · ${RIM_LABEL[rim]} ${size}″ · ${wheels} szt.`, amount_gr: base, minutes });
  } else if (svc.pricing === 'per_wheel') {
    base = svc.per_wheel_price_gr * wheels;
    lines.push({ code: svc.code, label: `${svc.name} · ${wheels} szt.`, amount_gr: base, minutes });
  } else {
    base = svc.flat_price_gr;
    lines.push({ code: svc.code, label: svc.name, amount_gr: base, minutes });
  }

  // Dopłata za typ pojazdu (np. SUV 120%) liczona od ceny podstawowej.
  let sur = 0;
  if (veh.factor_pct !== 100) {
    const a = mulDiv(base, veh.factor_pct - 100, 100);
    sur += a;
    lines.push({ code: 'veh:' + veh.code, label: `Dopłata: ${veh.label}`, amount_gr: a, minutes: veh.extra_minutes });
  } else if (veh.extra_minutes) {
    lines.push({ code: 'veh:' + veh.code, label: veh.label, amount_gr: 0, minutes: veh.extra_minutes });
  }
  minutes += veh.extra_minutes;

  const addSur = (code: string, kind: 'option' | 'extra') => {
    const s = book.surcharges.find((x) => x.code === code && x.kind === kind);
    if (!s) throw new QuoteError('Nieznana opcja: ' + code);
    const a = s.per_wheel ? s.amount_gr * wheels : s.amount_gr;
    const m = s.per_wheel ? s.minutes * wheels : s.minutes;
    lines.push({ code: kind + ':' + code, label: s.label + (s.per_wheel ? ` · ${wheels} szt.` : ''), amount_gr: a, minutes: m });
    minutes += m;
    return a;
  };
  for (const o of options) sur += addSur(o, 'option');
  let ext = 0;
  for (const e of extras) ext += addSur(e, 'extra');

  const subtotal = base + sur + ext;
  let disc = 0;
  let discountCode: string | null = null;
  if (inp.discountCode) {
    const code = inp.discountCode.trim().toUpperCase();
    const d = book.discounts.find((x) => x.code.toUpperCase() === code && x.active);
    const day = inp.date ?? new Date().toISOString().slice(0, 10);
    if (!d || (d.valid_from && day < d.valid_from) || (d.valid_to && day > d.valid_to)) throw new QuoteError('Kod rabatowy jest nieważny');
    disc = d.kind === 'pct' ? mulDiv(subtotal, d.value, 100) : Math.min(d.value, subtotal);
    discountCode = d.code;
    lines.push({ code: 'discount:' + d.code, label: `Rabat ${d.code}` + (d.kind === 'pct' ? ` (${d.value}%)` : ''), amount_gr: -disc, minutes: 0 });
  }
  const total = subtotal - disc;
  return {
    input: { service: svc.code, vehicle: veh.code, rimSize: size, rim, wheels, options, extras, discountCode },
    lines, base_gr: base, surcharges_gr: sur, extras_gr: ext, discount_gr: disc,
    total_gr: total, vat_gr: vatFromGross(total), minutes, storage_pickup: !!svc.storage_pickup,
  };
}
