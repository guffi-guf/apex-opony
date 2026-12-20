import type { DB } from './db.ts';
import { TenantScope } from './tenant.ts';
import { quote, QuoteError, type QuoteInput } from './pricing.ts';
import { availability, localNow, BookingError } from './booking.ts';
import { minToTime } from './availability.ts';
import { addDays } from './calendar.ts';

// ---------- Porównywarka APEX ----------
// Wyszukiwanie warsztatów: odległość, cena z cennika każdego warsztatu, najbliższy wolny termin.
// Zwracamy tylko dane publiczne warsztatów (bez klientów i bez szczegółów rezerwacji).

const R = 6371;
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function listedScopes(db: DB) {
  const rows = db.prepare(`SELECT * FROM tenants WHERE listed = 1 AND status != 'suspended' AND lat IS NOT NULL AND lng IS NOT NULL ORDER BY name LIMIT 200`).all() as any[];
  return rows.map((t) => new TenantScope(db, t));
}

function pub(sc: TenantScope) {
  const t = sc.t;
  return {
    slug: t.slug, name: t.name, city: t.city, address: t.address, phone: t.phone, about: t.about ?? '',
    lat: t.lat, lng: t.lng, accent: (() => { try { return JSON.parse(t.theme_json).accent ?? null; } catch { return null; } })(),
    hours: sc.allHours().map((h) => ({ dow: h.dow, open: minToTime(h.open_min), close: minToTime(h.close_min) })),
    stations: sc.stations().length,
  };
}

export function marketWorkshops(db: DB) {
  return listedScopes(db).map(pub);
}

/** Najbliższy wolny termin w ciągu `days` dni (dla klienta online). */
function firstFree(sc: TenantScope, q: QuoteInput, now: Date | undefined, days = 14) {
  const start = localNow(now).date;
  for (let i = 0; i < days; i++) {
    const date = addDays(start, i);
    if (!sc.hours(new Date(date + 'T12:00:00Z').getUTCDay())) continue;
    try {
      const a = availability(sc, { date, quote: q, now });
      const s = a.starts.find((x) => x.stations.length > 0);
      if (s) return { date, time: minToTime(s.start_min) };
    } catch (e) { if (!(e instanceof BookingError || e instanceof QuoteError)) throw e; return null; }
  }
  return null;
}

export function marketSearch(db: DB, body: any, now?: Date) {
  const lat = Number(body?.lat), lng = Number(body?.lng);
  const hasPos = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const radius = Math.min(200, Math.max(5, Number(body?.radiusKm) || 100));
  const q: QuoteInput = {
    service: String(body?.quote?.service ?? 'tire_change'), vehicle: String(body?.quote?.vehicle ?? 'car'),
    rim: body?.quote?.rim === 'alloy' ? 'alloy' : 'steel', rimSize: Number(body?.quote?.rimSize ?? 16), wheels: 4,
    options: Array.isArray(body?.quote?.options) ? body.quote.options.map(String).slice(0, 5) : [],
  };
  let list = listedScopes(db).map((sc) => ({ sc, km: hasPos ? distanceKm({ lat, lng }, { lat: sc.t.lat!, lng: sc.t.lng! }) : null }));
  if (hasPos) list = list.filter((x) => x.km! <= radius).sort((a, b) => a.km! - b.km!);
  list = list.slice(0, 50);
  const results = list.map(({ sc, km }) => {
    let price: { total_gr: number; minutes: number; lines: any[] } | null = null;
    try { const qt = quote(sc.priceBook(), q); price = { total_gr: qt.total_gr, minutes: qt.minutes, lines: qt.lines }; } catch (e) { if (!(e instanceof QuoteError)) throw e; }
    return { ...pub(sc), km: km == null ? null : Math.round(km * 10) / 10, price, first: price ? firstFree(sc, q, now) : null };
  });
  return { hasPosition: hasPos, radiusKm: radius, quote: q, results };
}
