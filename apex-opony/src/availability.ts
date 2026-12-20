// Silnik dostępności: czyste funkcje, łatwe do przeniesienia i testowania.

export interface DayHours { open_min: number; close_min: number; break_start: number | null; break_end: number | null }
export interface Closure { station_id: string | null; start_min: number; end_min: number }
export interface Station { id: string; name: string }

export interface AvailabilityInput {
  date: string;                 // YYYY-MM-DD
  hours: DayHours | null;       // null = zamknięte
  stations: Station[];
  closures: Closure[];          // dni wolne, blokady, urlopy (całość lub stanowisko)
  taken: Set<string>;           // `${stationId}|${slotMin}`
  durationMin: number;
  slotMin: number;              // ziarno siatki, np. 15
  stepMin?: number;             // co ile pokazywać godziny startu (domyślnie 30)
  earliestStart?: number | null;// np. teraz + czas przygotowania opon (minuty od północy) albo null
}

export interface FreeStart { start_min: number; end_min: number; stations: string[] }

export const roundUp = (v: number, to: number) => Math.ceil(v / to) * to;

export function slotsOf(start: number, duration: number, slot: number): number[] {
  const out: number[] = [];
  for (let m = start; m < start + duration; m += slot) out.push(m);
  return out;
}

function blocked(c: Closure[], stationId: string, a: number, b: number) {
  return c.some((x) => (x.station_id === null || x.station_id === stationId) && x.start_min < b && a < x.end_min);
}

export function freeStarts(inp: AvailabilityInput): FreeStart[] {
  const { hours, slotMin } = inp;
  if (!hours) return [];
  const dur = roundUp(Math.max(inp.durationMin, slotMin), slotMin);
  const step = inp.stepMin ?? 30;
  const out: FreeStart[] = [];
  for (let s = hours.open_min; s + dur <= hours.close_min; s += step) {
    const e = s + dur;
    if (inp.earliestStart != null && s < inp.earliestStart) continue;
    if (hours.break_start != null && hours.break_end != null && hours.break_start < e && s < hours.break_end) continue;
    const free = inp.stations.filter((st) =>
      !blocked(inp.closures, st.id, s, e) &&
      slotsOf(s, dur, slotMin).every((m) => !inp.taken.has(`${st.id}|${m}`)));
    if (free.length) out.push({ start_min: s, end_min: e, stations: free.map((x) => x.id) });
  }
  return out;
}

export const minToTime = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
export function timeToMin(t: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (!m || +m[1] > 23 || +m[2] > 59) throw new Error('Zła godzina');
  return +m[1] * 60 + +m[2];
}
export function isDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !isNaN(+d) && d.toISOString().slice(0, 10) === s;
}
/** Dzień tygodnia 0=niedziela, liczony bez stref czasowych. */
export const dowOf = (date: string) => new Date(date + 'T12:00:00Z').getUTCDay();
