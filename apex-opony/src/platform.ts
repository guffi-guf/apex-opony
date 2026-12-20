import type { DB } from './db.ts';
import { tx, nowIso } from './db.ts';
import { BookingError } from './booking.ts';
import { insertTenant } from './seed.ts';
import { createUser } from './auth.ts';
import { TenantScope } from './tenant.ts';
import { randomToken } from './security.ts';

// ---------- Panel administratora platformy ----------
// Administrator zakłada warsztaty i zmienia ich status/abonament.
// Nie widzi danych osobowych klientów warsztatów – tylko liczby.

const bad = (m: string) => new BookingError('BAD_INPUT', m);
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const PLANS = ['BASIC', 'PRO', 'PREMIUM'];
const STATUSES = ['demo', 'trial', 'active', 'suspended'];
// Polskie litery w adresie zamieniamy na zwykłe (np. "Łódź" -> "lodz").
export function slugify(s: string) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export function listTenants(db: DB) {
  const rows = db.prepare(`SELECT t.id, t.slug, t.name, t.city, t.status, t.plan, t.created_at,
      (SELECT email FROM users u WHERE u.tenant_id = t.id AND u.role = 'owner' ORDER BY u.created_at LIMIT 1) AS owner_email,
      (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND u.active = 1) AS staff
    FROM tenants t ORDER BY t.created_at`).all() as any[];
  // stats() liczy przez TenantScope, który nie obsługuje zawieszonych – liczymy bezpośrednio
  const count = (sql: string, id: string) => (db.prepare(sql).get(id) as any).n as number;
  return rows.map((t) => ({
    ...t,
    stats: {
      customers: count(`SELECT COUNT(*) n FROM customers WHERE tenant_id = ?`, t.id),
      bookings: count(`SELECT COUNT(*) n FROM bookings WHERE tenant_id = ?`, t.id),
      bookings30: count(`SELECT COUNT(*) n FROM bookings WHERE tenant_id = ? AND created_at >= strftime('%Y-%m-%dT%H:%M:%S','now','-30 days')`, t.id),
      tireSets: count(`SELECT COUNT(*) n FROM tire_sets WHERE tenant_id = ? AND status != 'released'`, t.id),
    },
  }));
}

export function createTenant(db: DB, adminId: string, inp: any) {
  const name = clean(inp?.name, 60), city = clean(inp?.city, 60), address = clean(inp?.address, 120), phone = clean(inp?.phone, 20);
  const slug = clean(inp?.slug, 40).toLowerCase() || slugify(`${name} ${city}`);
  const ownerEmail = clean(inp?.ownerEmail, 120).toLowerCase(), ownerName = clean(inp?.ownerName, 80);
  const plan = String(inp?.plan ?? 'BASIC'), status = String(inp?.status ?? 'trial');
  const stations = Number(inp?.stations ?? 2);
  if (name.length < 2) throw bad('Podaj nazwę warsztatu');
  if (!/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(slug)) throw bad('Adres strony: 3–40 znaków, małe litery, cyfry i myślniki');
  if (['api', 'w', 'panel', 'admin', 'www'].includes(slug)) throw bad('Ten adres jest zarezerwowany');
  if (!/^[+\d][\d ]{6,18}$/.test(phone)) throw bad('Podaj telefon warsztatu');
  if (address.length < 5) throw bad('Podaj adres warsztatu');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail)) throw bad('Podaj e-mail właściciela');
  if (ownerName.length < 2) throw bad('Podaj imię i nazwisko właściciela');
  if (!PLANS.includes(plan)) throw bad('Nieznany abonament');
  if (!['trial', 'active'].includes(status)) throw bad('Nowy warsztat: okres próbny albo aktywny');
  if (!(Number.isInteger(stations) && stations >= 1 && stations <= 20)) throw bad('Stanowiska: od 1 do 20');
  if (db.prepare(`SELECT 1 FROM tenants WHERE slug = ?`).get(slug)) throw bad('Warsztat z takim adresem już istnieje');
  if (db.prepare(`SELECT 1 FROM users WHERE email = ?`).get(ownerEmail)) throw bad('Ten e-mail ma już konto w systemie');
  // Hasło startowe pokazujemy raz – właściciel zmienia je po pierwszym logowaniu.
  const password = randomToken(9);
  return tx(db, () => {
    const id = insertTenant(db, {
      slug, name, city, address, phone, theme: { accent: '#FF5B1F', mode: 'dark' }, stations, priceFactorPct: 100,
      hours: [[1, 480, 1020, null, null], [2, 480, 1020, null, null], [3, 480, 1020, null, null], [4, 480, 1020, null, null], [5, 480, 1020, null, null], [6, 480, 780, null, null]],
    }, status as 'trial' | 'active', plan);
    createUser(db, { tenant_id: id, email: ownerEmail, name: ownerName, role: 'owner', password });
    db.prepare(`INSERT INTO audit_log (tenant_id, user_id, action, entity, entity_id, data_json, at) VALUES (?,?,?,?,?,?,?)`)
      .run(id, adminId, 'platform.tenant.create', 'tenant', id, JSON.stringify({ slug, plan, status }), nowIso());
    return { id, slug, ownerEmail, password, clientUrl: `/w/${slug}` };
  });
}

export function updateTenant(db: DB, adminId: string, id: string, inp: any) {
  const t = db.prepare(`SELECT * FROM tenants WHERE id = ?`).get(id) as any;
  if (!t) throw new BookingError('NOT_FOUND', 'Nie znaleziono warsztatu');
  const status = inp?.status === undefined ? t.status : String(inp.status);
  const plan = inp?.plan === undefined ? t.plan : String(inp.plan);
  if (!STATUSES.includes(status)) throw bad('Nieznany status');
  if (!PLANS.includes(plan)) throw bad('Nieznany abonament');
  tx(db, () => {
    db.prepare(`UPDATE tenants SET status = ?, plan = ? WHERE id = ?`).run(status, plan, id);
    // Zawieszenie wylogowuje pracowników warsztatu.
    if (status === 'suspended') db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ?)`).run(id);
    db.prepare(`INSERT INTO audit_log (tenant_id, user_id, action, entity, entity_id, data_json, at) VALUES (?,?,?,?,?,?,?)`)
      .run(id, adminId, 'platform.tenant.update', 'tenant', id, JSON.stringify({ status, plan }), nowIso());
  });
  return listTenants(db).find((x) => x.id === id);
}

/** Czy ten adres strony klienta należy do aktywnego warsztatu (dla /w/<slug>). */
export const tenantExists = (db: DB, slug: string) => !!TenantScope.bySlug(db, slug);
