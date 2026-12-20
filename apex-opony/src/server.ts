import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import type { DB } from './db.ts';
import { TenantScope } from './tenant.ts';
import { quote, QuoteError } from './pricing.ts';
import { availability, createBooking, cancelByToken, rescheduleByToken, publicBookingView, setStatus, BookingError } from './booking.ts';
import { storageOverview, locationMap, labels, addLocations, listSets, getSet, intakeSet, moveSet, prepareSet, releaseSet, markPaid, remindSet, updateSet } from './storage.ts';
import { login, logout, sessionUser, requirePerm, canSetStatus, changePassword, AuthError, SESSION_HOURS, type SessionUser } from './auth.ts';
import { getSettings, saveWorkshop, saveHours, addStation, updateStation, savePrices } from './settings.ts';
import { listTenants, createTenant, updateTenant } from './platform.ts';
import { marketWorkshops, marketSearch } from './market.ts';
import { RateLimiter, sha256 } from './security.ts';
import { minToTime, isDate } from './availability.ts';
import { calendarRange, moveBooking, assignEmployee, addClosure, removeClosure, staffCreate, nextFreeToday, addWaitlist, listWaitlist, waitlistFor, setWaitlistStatus, notifyWaitlist, dashboard, listRequests } from './calendar.ts';

const MAX_BODY = 32 * 1024;

class HttpError extends Error {
  status: number; code: string;
  constructor(status: number, msg: string, code = 'ERROR') { super(msg); this.status = status; this.code = code; }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    ...headers,
  });
  res.end(data);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  if (!/application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Wymagany JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Za duże żądanie');
    chunks.push(c as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'Nieprawidłowy JSON'); }
}

const cookie = (req: http.IncomingMessage, name: string) =>
  (req.headers.cookie ?? '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1];

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.mp4': 'video/mp4', '.ico': 'image/x-icon' };

function publicConfig(scope: TenantScope) {
  const book = scope.priceBook();
  return {
    workshop: { slug: scope.t.slug, name: scope.t.name, city: scope.t.city, address: scope.t.address, phone: scope.t.phone, theme: JSON.parse(scope.t.theme_json) },
    services: book.services.map((s) => ({ code: s.code, name: s.name, pricing: s.pricing })),
    vehicleTypes: book.vehicleTypes.map((v) => ({ code: v.code, label: v.label })),
    options: book.surcharges.filter((s) => s.kind === 'option').map((s) => ({ code: s.code, label: s.label, amount_gr: s.amount_gr, per_wheel: !!s.per_wheel })),
    extras: book.surcharges.filter((s) => s.kind === 'extra').map((s) => ({ code: s.code, label: s.label, amount_gr: s.amount_gr, per_wheel: !!s.per_wheel })),
    rimSizes: [...new Set(book.rimPrices.map((r) => r.size))].sort((a, b) => a - b),
    hours: scope.allHours().map((h) => ({ dow: h.dow, open: minToTime(h.open_min), close: minToTime(h.close_min) })),
    stations: scope.stations().length,
  };
}

export interface AppOptions { db: DB; publicDir?: string; secureCookies?: boolean; now?: () => Date }

export function createApp(opts: AppOptions) {
  const { db } = opts;
  const general = new RateLimiter(240);
  const writes = new RateLimiter(30);
  const logins = new RateLimiter(10);

  const tenantOf = (slug: string) => {
    const s = TenantScope.bySlug(db, slug);
    if (!s) throw new HttpError(404, 'Nie znaleziono warsztatu', 'NOT_FOUND');
    return s;
  };
  const staffScope = (u: SessionUser) => {
    if (!u.tenant_id) throw new HttpError(403, 'To konto nie należy do warsztatu', 'FORBIDDEN');
    const s = TenantScope.byId(db, u.tenant_id);
    if (!s) throw new HttpError(403, 'Konto warsztatu jest zawieszone', 'FORBIDDEN');
    return s;
  };

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const ip = (req.socket.remoteAddress ?? '?');
    const m = req.method ?? 'GET';
    if (!general.take(ip)) throw new HttpError(429, 'Zbyt wiele zapytań. Spróbuj za chwilę.', 'RATE_LIMIT');
    if (m !== 'GET' && !writes.take(ip + '|w')) throw new HttpError(429, 'Zbyt wiele zapytań. Spróbuj za chwilę.', 'RATE_LIMIT');
    // Ochrona formularzy przed CSRF: zmiany tylko z tego samego źródła.
    if (m !== 'GET' && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw new HttpError(403, 'Nieprawidłowe źródło żądania', 'FORBIDDEN');

    // Aplikacja dla klientów danego warsztatu: /w/<adres-warsztatu>
    if (p[0] === 'w' && m === 'GET') {
      if (!p[1] || !TenantScope.bySlug(db, p[1])) throw new HttpError(404, 'Nie ma takiego warsztatu', 'NOT_FOUND');
      if (p.length > 2) return serveStatic('/' + p.slice(2).join('/'), req, res);
      return serveStatic('/index.html', req, res);
    }
    if (p[0] !== 'api') return serveStatic(url.pathname, req, res);

    if (p[1] === 'health') return send(res, 200, { ok: true });

    // ---------- porównywarka APEX (publiczna) ----------
    if (p[1] === 'market') {
      if (p[2] === 'workshops' && m === 'GET') return send(res, 200, { workshops: marketWorkshops(db) });
      if (p[2] === 'search' && m === 'POST') return send(res, 200, marketSearch(db, await readJson(req), opts.now?.()));
    }

    // ---------- publiczne (klient bez konta) ----------
    if (p[1] === 'public' && p[2]) {
      const scope = tenantOf(p[2]);
      if (p[3] === 'config' && m === 'GET') return send(res, 200, publicConfig(scope));
      if (p[3] === 'quote' && m === 'POST') {
        const body = await readJson(req);
        return send(res, 200, quote(scope.priceBook(), body));
      }
      if (p[3] === 'availability' && m === 'POST') {
        const body = await readJson(req);
        const r = availability(scope, { date: body.date, quote: body.quote, now: opts.now?.() });
        return send(res, 200, { quote: r.quote, times: r.starts.map((s) => ({ time: minToTime(s.start_min), end: minToTime(s.end_min), free: s.stations.length })) });
      }
      if (p[3] === 'bookings' && m === 'POST') {
        const body = await readJson(req);
        const r = createBooking(db, scope, { date: body.date, time: body.time, quote: body.quote, customer: body.customer, now: opts.now?.() });
        // stationId i id nie trafiają do klienta; tylko numer i jednorazowy link zarządzania
        return send(res, 201, { number: r.number, date: r.date, time: r.time, end: r.end, total_gr: r.quote.total_gr, lines: r.quote.lines, manageToken: r.manageToken });
      }
      if (p[3] === 'manage' && p[4]) {
        if (!logins.take(ip + '|manage')) throw new HttpError(429, 'Zbyt wiele prób', 'RATE_LIMIT');
        if (m === 'GET' && !p[5]) {
          const b = scope.bookingByTokenHash(sha256(p[4]));
          if (!b) throw new HttpError(404, 'Nie znaleziono rezerwacji', 'NOT_FOUND');
          return send(res, 200, publicBookingView(scope, b));
        }
        if (m === 'POST' && p[5] === 'cancel') return send(res, 200, cancelByToken(db, scope, p[4]));
        if (m === 'POST' && p[5] === 'reschedule') {
          const body = await readJson(req);
          return send(res, 200, rescheduleByToken(db, scope, p[4], body.date, body.time, opts.now?.()));
        }
      }
    }

    // ---------- logowanie ----------
    if (p[1] === 'auth') {
      if (p[2] === 'login' && m === 'POST') {
        const body = await readJson(req);
        if (!logins.take(ip + '|' + String(body.email).toLowerCase())) throw new HttpError(429, 'Zbyt wiele prób logowania. Odczekaj minutę.', 'RATE_LIMIT');
        const r = login(db, body.email, body.password, body.totp);
        const flags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_HOURS * 3600}${opts.secureCookies ? '; Secure' : ''}`;
        return send(res, 200, { user: r.user }, { 'set-cookie': `sid=${r.token}; ${flags}` });
      }
      if (p[2] === 'logout' && m === 'POST') {
        logout(db, cookie(req, 'sid'));
        return send(res, 200, { ok: true }, { 'set-cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
      }
      if (p[2] === 'password' && m === 'POST') {
        const u = sessionUser(db, cookie(req, 'sid'));
        if (!u) throw new AuthError('NO_SESSION', 'Zaloguj się');
        const body = await readJson(req);
        return send(res, 200, changePassword(db, u.id, body.current, body.next, sha256(cookie(req, 'sid') ?? '')));
      }
      if (p[2] === 'me' && m === 'GET') {
        const u = sessionUser(db, cookie(req, 'sid'));
        if (!u) throw new AuthError('NO_SESSION', 'Zaloguj się');
        const t = u.tenant_id ? TenantScope.byId(db, u.tenant_id) : null;
        return send(res, 200, { user: u, workshop: t ? { slug: t.t.slug, name: t.t.name, theme: JSON.parse(t.t.theme_json) } : null });
      }
    }

    // ---------- panel warsztatu ----------
    if (p[1] === 'staff') {
      const user = sessionUser(db, cookie(req, 'sid'));
      if (p[2] === 'bookings' && m === 'GET') {
        const u = requirePerm(user, 'bookings.read');
        const date = url.searchParams.get('date') ?? '';
        if (!isDate(date)) throw new HttpError(400, 'Podaj datę', 'BAD_INPUT');
        return send(res, 200, { bookings: staffScope(u).listBookings(date) });
      }
      if (p[2] === 'bookings' && p[3] && p[4] === 'status' && m === 'POST') {
        const u = requirePerm(user, 'bookings.status');
        const body = await readJson(req);
        if (!canSetStatus(u, body.status)) throw new AuthError('FORBIDDEN', 'Brak uprawnień do tego statusu');
        const scope = staffScope(u);
        const b = setStatus(db, scope, u.id, p[3], body.status);
        const freed = b.status === 'cancelled' || b.status === 'no_show';
        return send(res, 200, { id: b.id, status: b.status, waitlist: freed ? waitlistFor(scope, b.date) : [] });
      }
      if (p[2] === 'bookings' && m === 'POST' && !p[3]) {
        const u = requirePerm(user, 'calendar.edit');
        const body = await readJson(req);
        const r = staffCreate(db, staffScope(u), u.id, { ...body, now: opts.now?.() });
        return send(res, 201, { id: r.id, number: r.number, date: r.date, time: r.time, end: r.end, stationId: r.stationId, total_gr: r.quote.total_gr });
      }
      if (p[2] === 'bookings' && p[3] && p[4] === 'move' && m === 'POST') {
        const u = requirePerm(user, 'calendar.edit');
        const body = await readJson(req);
        const scope = staffScope(u);
        const r = moveBooking(db, scope, u.id, p[3], { date: body.date, time: body.time, stationId: body.stationId });
        return send(res, 200, { ...r, waitlist: waitlistFor(scope, r.freed.date) });
      }
      if (p[2] === 'bookings' && p[3] && p[4] === 'employee' && m === 'POST') {
        const u = requirePerm(user, 'calendar.edit');
        const body = await readJson(req);
        return send(res, 200, assignEmployee(staffScope(u), u.id, p[3], body.employeeId || null));
      }
      if (p[2] === 'calendar' && m === 'GET') {
        const u = requirePerm(user, 'bookings.read');
        return send(res, 200, calendarRange(staffScope(u), url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? ''));
      }
      if (p[2] === 'requests' && m === 'GET') {
        const u = requirePerm(user, 'bookings.read');
        return send(res, 200, { requests: listRequests(staffScope(u), opts.now?.()) });
      }
      if (p[2] === 'dashboard' && m === 'GET') {
        const u = requirePerm(user, 'bookings.read');
        return send(res, 200, dashboard(staffScope(u), opts.now?.()));
      }
      if (p[2] === 'config' && m === 'GET') {
        const u = requirePerm(user, 'bookings.read');
        return send(res, 200, publicConfig(staffScope(u)));
      }
      if (p[2] === 'availability' && m === 'POST') {
        const u = requirePerm(user, 'calendar.edit');
        const body = await readJson(req);
        const r = availability(staffScope(u), { date: body.date, quote: body.quote, now: opts.now?.(), staff: true });
        return send(res, 200, { quote: r.quote, times: r.starts.map((s) => ({ time: minToTime(s.start_min), end: minToTime(s.end_min), stations: s.stations })) });
      }
      if (p[2] === 'free-today' && m === 'POST') {
        const u = requirePerm(user, 'calendar.edit');
        return send(res, 200, nextFreeToday(staffScope(u), await readJson(req), opts.now?.()));
      }
      if (p[2] === 'closures' && m === 'POST' && !p[3]) {
        const u = requirePerm(user, 'calendar.edit');
        return send(res, 201, addClosure(db, staffScope(u), u.id, await readJson(req)));
      }
      if (p[2] === 'closures' && p[3] && m === 'DELETE') {
        const u = requirePerm(user, 'calendar.edit');
        return send(res, 200, removeClosure(staffScope(u), u.id, p[3]));
      }
      if (p[2] === 'waitlist' && m === 'GET') {
        const u = requirePerm(user, 'calendar.edit');
        return send(res, 200, { waitlist: listWaitlist(staffScope(u)) });
      }
      if (p[2] === 'waitlist' && m === 'POST' && !p[3]) {
        const u = requirePerm(user, 'calendar.edit');
        return send(res, 201, addWaitlist(staffScope(u), u.id, await readJson(req)));
      }
      if (p[2] === 'waitlist' && p[3] && p[4] === 'status' && m === 'POST') {
        const u = requirePerm(user, 'calendar.edit');
        return send(res, 200, setWaitlistStatus(staffScope(u), u.id, p[3], (await readJson(req)).status));
      }
      if (p[2] === 'waitlist' && p[3] && p[4] === 'notify' && m === 'POST') {
        const u = requirePerm(user, 'calendar.edit');
        const body = await readJson(req);
        return send(res, 200, notifyWaitlist(staffScope(u), u.id, p[3], String(body.date ?? ''), String(body.time ?? '')));
      }
      // ---------- ustawienia warsztatu ----------
      if (p[2] === 'settings') {
        const u = requirePerm(user, 'settings.write');
        const sc = staffScope(u);
        if (m === 'GET' && !p[3]) return send(res, 200, getSettings(sc));
        if (m === 'POST' && p[3] === 'workshop') return send(res, 200, saveWorkshop(db, sc, u.id, await readJson(req)));
        if (m === 'POST' && p[3] === 'hours') return send(res, 200, saveHours(db, sc, u.id, (await readJson(req)).days));
        if (m === 'POST' && p[3] === 'prices') return send(res, 200, savePrices(db, sc, u.id, await readJson(req)));
        if (m === 'POST' && p[3] === 'stations' && !p[4]) return send(res, 200, addStation(sc, u.id, (await readJson(req)).name));
        if (m === 'POST' && p[3] === 'stations' && p[4]) return send(res, 200, updateStation(sc, u.id, p[4], await readJson(req)));
      }
      // ---------- przechowalnia opon ----------
      if (p[2] === 'storage') {
        const id = p[4], act = p[5];
        if (m === 'GET' && !p[3]) return send(res, 200, storageOverview(staffScope(requirePerm(user, 'storage.read')), opts.now?.()));
        if (m === 'GET' && p[3] === 'map') return send(res, 200, locationMap(staffScope(requirePerm(user, 'storage.read'))));
        if (m === 'GET' && p[3] === 'labels') {
          const u = requirePerm(user, 'storage.read');
          const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, 200);
          return send(res, 200, { labels: labels(staffScope(u), ids) });
        }
        if (m === 'GET' && p[3] === 'customers') {
          const u = requirePerm(user, 'storage.write');
          return send(res, 200, { customers: staffScope(u).listCustomers(url.searchParams.get('q') ?? '', 15) });
        }
        if (m === 'POST' && p[3] === 'locations') {
          const u = requirePerm(user, 'storage.setup');
          return send(res, 201, addLocations(staffScope(u), u.id, await readJson(req)));
        }
        if (p[3] === 'sets') {
          if (m === 'GET' && !id) {
            const u = requirePerm(user, 'storage.read');
            const sp = url.searchParams;
            return send(res, 200, { sets: listSets(staffScope(u), { q: sp.get('q') ?? '', status: sp.get('status') ?? 'active', season: sp.get('season') ?? '' }) });
          }
          if (m === 'GET' && id && !act) return send(res, 200, getSet(staffScope(requirePerm(user, 'storage.read')), id));
          if (m === 'POST' && !id) {
            const u = requirePerm(user, 'storage.write');
            return send(res, 201, intakeSet(db, staffScope(u), u.id, await readJson(req), opts.now?.()));
          }
          if (m === 'POST' && id && act) {
            const u = requirePerm(user, 'storage.write');
            const sc = staffScope(u);
            const body = await readJson(req);
            if (act === 'move') return send(res, 200, moveSet(db, sc, u.id, id, body.to));
            if (act === 'prepare') return send(res, 200, prepareSet(db, sc, u.id, id, body.prepared !== false));
            if (act === 'release') return send(res, 200, releaseSet(db, sc, u.id, id, body.note));
            if (act === 'paid') return send(res, 200, markPaid(sc, u.id, id, body.months));
            if (act === 'remind') return send(res, 200, remindSet(sc, u.id, id));
            if (act === 'update') return send(res, 200, updateSet(sc, u.id, id, body));
          }
        }
      }
      if (p[2] === 'customers' && m === 'GET') {
        const u = requirePerm(user, 'customers.read');
        return send(res, 200, { customers: staffScope(u).listCustomers(url.searchParams.get('q') ?? '') });
      }
    }

    // ---------- Administrator platformy: warsztaty, status, abonament – bez danych osobowych klientów ----------
    if (p[1] === 'admin' && p[2] === 'tenants') {
      const a = requirePerm(sessionUser(db, cookie(req, 'sid')), 'platform.read');
      if (m === 'GET' && !p[3]) return send(res, 200, { tenants: listTenants(db) });
      if (m === 'POST' && !p[3]) return send(res, 201, createTenant(db, a.id, await readJson(req)));
      if (m === 'POST' && p[3]) return send(res, 200, updateTenant(db, a.id, p[3], await readJson(req)));
    }

    throw new HttpError(404, 'Nie znaleziono', 'NOT_FOUND');
  }

  async function serveStatic(pathname: string, req: http.IncomingMessage, res: http.ServerResponse) {
    if (!opts.publicDir) throw new HttpError(404, 'Nie znaleziono', 'NOT_FOUND');
    const rel = normalize(pathname === '/' ? '/market.html' : pathname).replace(/^(\.\.[/\\])+/, '');
    const file = join(opts.publicDir, rel);
    if (!file.startsWith(opts.publicDir)) throw new HttpError(403, 'Zabronione', 'FORBIDDEN');
    let data: Buffer;
    try { data = await readFile(file); } catch { throw new HttpError(404, 'Nie znaleziono', 'NOT_FOUND'); }
    const type = MIME[extname(file)] ?? 'application/octet-stream';
    const cache = extname(file) === '.html' || extname(file) === '.js' ? 'no-cache' : 'public, max-age=86400';
    // Zakresy bajtów: Safari na iPhonie odtwarza film tylko z obsługą Range.
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const size = data.length;
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start); end = Math.min(size - 1, end);
      if (start > end) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'x-content-type-options': 'nosniff', 'cache-control': cache });
      return res.end(data.subarray(start, end + 1));
    }
    res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': data.length, 'x-content-type-options': 'nosniff', 'cache-control': cache });
    res.end(data);
  }

  return http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
      if (e instanceof AuthError) return send(res, e.code === 'FORBIDDEN' ? 403 : 401, { error: e.code, message: e.message });
      if (e instanceof BookingError) return send(res, e.code === 'NOT_FOUND' ? 404 : e.code === 'SLOT_TAKEN' ? 409 : 400, { error: e.code, message: e.message });
      if (e instanceof QuoteError) return send(res, 400, { error: 'BAD_INPUT', message: e.message });
      console.error(e);
      send(res, 500, { error: 'SERVER', message: 'Błąd serwera' });
    });
  });
}
