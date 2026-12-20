import { scryptSync, randomBytes, timingSafeEqual, createHash, createHmac, randomUUID } from 'node:crypto';

export const uid = () => randomUUID();

// Hasła: scrypt (wbudowany w Node), sól 16 B, parametry zapisane w hashu.
const N = 16384, R = 8, P = 1, KEYLEN = 64;
export function hashPassword(pw: string): string {
  if (typeof pw !== 'string' || pw.length < 10) throw new Error('Hasło musi mieć co najmniej 10 znaków');
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, s, k] = parts;
  const key = Buffer.from(k, 'base64');
  const got = scryptSync(String(pw), Buffer.from(s, 'base64'), key.length, { N: +n, r: +r, p: +p });
  return timingSafeEqual(key, got);
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// TOTP (RFC 6238) dla administratorów – zgodne z Google Authenticator.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret(): string {
  const b = randomBytes(20);
  let bits = '', out = '';
  for (const x of b) bits += x.toString(2).padStart(8, '0');
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function b32decode(s: string): Buffer {
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase()) {
    const v = B32.indexOf(c);
    if (v < 0) throw new Error('Zły sekret TOTP');
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
export function totp(secret: string, t = Date.now(), step = 30): string {
  const counter = Math.floor(t / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', b32decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
  return code;
}
export function verifyTotp(secret: string, code: string, t = Date.now()): boolean {
  if (!/^\d{6}$/.test(code ?? '')) return false;
  return [-1, 0, 1].some((d) => totp(secret, t + d * 30_000) === code);
}

// Prosty limiter zapytań (token bucket w pamięci). Na produkcji przy kilku
// instancjach – wspólny magazyn (Redis/Postgres).
export class RateLimiter {
  private b = new Map<string, { tokens: number; at: number }>();
  private perMinute: number;
  constructor(perMinute: number) { this.perMinute = perMinute; }
  take(key: string, now = Date.now()): boolean {
    const rate = this.perMinute / 60_000;
    const cur = this.b.get(key) ?? { tokens: this.perMinute, at: now };
    cur.tokens = Math.min(this.perMinute, cur.tokens + (now - cur.at) * rate);
    cur.at = now;
    const ok = cur.tokens >= 1;
    if (ok) cur.tokens -= 1;
    this.b.set(key, cur);
    if (this.b.size > 50_000) this.b.clear();
    return ok;
  }
}
