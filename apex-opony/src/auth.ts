import type { DB } from './db.ts';
import { nowIso } from './db.ts';
import { verifyPassword, verifyTotp, randomToken, sha256, hashPassword, uid } from './security.ts';

export type Role = 'superadmin' | 'owner' | 'manager' | 'reception' | 'mechanic' | 'storekeeper';
export interface SessionUser { id: string; tenant_id: string | null; email: string; name: string; role: Role }

export const SESSION_HOURS = 12;
const ADMIN_ROLES: Role[] = ['superadmin', 'owner'];

export class AuthError extends Error {
  code: 'BAD_LOGIN' | 'TOTP_REQUIRED' | 'FORBIDDEN' | 'NO_SESSION';
  constructor(code: 'BAD_LOGIN' | 'TOTP_REQUIRED' | 'FORBIDDEN' | 'NO_SESSION', msg: string) { super(msg); this.code = code; }
}

export function createUser(db: DB, u: { tenant_id: string | null; email: string; name: string; role: Role; password: string; totp_secret?: string | null }) {
  const id = uid();
  db.prepare(`INSERT INTO users (id, tenant_id, email, name, role, pass_hash, totp_secret, created_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, u.tenant_id, u.email.toLowerCase(), u.name, u.role, hashPassword(u.password), u.totp_secret ?? null, nowIso());
  return id;
}

/** Logowanie. Administratorzy (superadmin, właściciel) z włączonym TOTP muszą podać kod. */
export function login(db: DB, email: string, password: string, totpCode?: string) {
  const u = db.prepare(`SELECT * FROM users WHERE email = ? AND active = 1`).get(String(email ?? '').toLowerCase()) as any;
  // Zawsze liczymy scrypt, żeby czas odpowiedzi nie zdradzał, czy konto istnieje.
  const ok = verifyPassword(String(password ?? ''), u?.pass_hash ?? 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86));
  if (!u || !ok) throw new AuthError('BAD_LOGIN', 'Nieprawidłowy e-mail lub hasło');
  if (u.totp_secret && ADMIN_ROLES.includes(u.role)) {
    if (!totpCode) throw new AuthError('TOTP_REQUIRED', 'Podaj kod z aplikacji uwierzytelniającej');
    if (!verifyTotp(u.totp_secret, totpCode)) throw new AuthError('BAD_LOGIN', 'Nieprawidłowy kod');
  }
  const token = randomToken();
  const now = Date.now();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)`)
    .run(sha256(token), u.id, now + SESSION_HOURS * 3600_000, now);
  db.prepare(`INSERT INTO audit_log (tenant_id, user_id, action, entity, entity_id, at) VALUES (?,?,?,?,?,?)`)
    .run(u.tenant_id, u.id, 'auth.login', 'user', u.id, nowIso());
  return { token, user: { id: u.id, tenant_id: u.tenant_id, email: u.email, name: u.name, role: u.role } as SessionUser };
}

export function sessionUser(db: DB, token: string | undefined): SessionUser | null {
  if (!token) return null;
  const r = db.prepare(`SELECT u.id, u.tenant_id, u.email, u.name, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND u.active = 1`).get(sha256(token)) as any;
  if (!r || r.expires_at < Date.now()) return null;
  return { id: r.id, tenant_id: r.tenant_id, email: r.email, name: r.name, role: r.role };
}

export function logout(db: DB, token: string | undefined) {
  if (token) db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(sha256(token));
}

/** Uprawnienia egzekwowane po stronie serwera. */
export const PERMS: Record<string, Role[]> = {
  'bookings.read': ['owner', 'manager', 'reception', 'mechanic', 'storekeeper'],
  'bookings.status': ['owner', 'manager', 'reception', 'mechanic'],
  'bookings.create': ['owner', 'manager', 'reception'],
  'calendar.edit': ['owner', 'manager', 'reception'],
  'customers.read': ['owner', 'manager', 'reception'],
  'settings.write': ['owner'],
  'storage.read': ['owner', 'manager', 'reception', 'mechanic', 'storekeeper'],
  'storage.write': ['owner', 'manager', 'reception', 'storekeeper'],
  'storage.setup': ['owner', 'manager'],
  'platform.read': ['superadmin'],
};
export function requirePerm(u: SessionUser | null, perm: string): SessionUser {
  if (!u) throw new AuthError('NO_SESSION', 'Zaloguj się');
  if (!PERMS[perm]?.includes(u.role)) throw new AuthError('FORBIDDEN', 'Brak uprawnień');
  return u;
}
/** Mechanik może tylko prowadzić wizytę: przyjechał → w realizacji → do odbioru → zakończona. */
export function canSetStatus(u: SessionUser, status: string) {
  if (u.role === 'mechanic') return ['arrived', 'in_progress', 'ready', 'done'].includes(status);
  return true;
}

/** Zmiana własnego hasła (np. hasła startowego od administratora). Wylogowuje inne sesje. */
export function changePassword(db: DB, userId: string, current: string, next: string, keepTokenHash?: string) {
  const u = db.prepare(`SELECT pass_hash FROM users WHERE id = ?`).get(userId) as any;
  if (!u || !verifyPassword(String(current ?? ''), u.pass_hash)) throw new AuthError('BAD_LOGIN', 'Obecne hasło jest nieprawidłowe');
  const pw = String(next ?? '');
  if (pw.length < 10) throw new AuthError('BAD_LOGIN', 'Nowe hasło musi mieć co najmniej 10 znaków');
  db.prepare(`UPDATE users SET pass_hash = ? WHERE id = ?`).run(hashPassword(pw), userId);
  db.prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`).run(userId, keepTokenHash ?? '');
  return { ok: true };
}
