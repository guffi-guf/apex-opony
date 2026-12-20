import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type DB } from '../src/db.ts';
import { insertTenant } from '../src/seed.ts';
import { TenantScope } from '../src/tenant.ts';
import { createUser } from '../src/auth.ts';

export const PW = 'test-haslo-123';
export const NOW = new Date('2026-12-20T08:00:00Z'); // niedziela
export const TUE = '2026-12-22';

export function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'apex-'));
  const path = join(dir, 'test.db');
  const db = openDb(path);
  const hoursA: [number, number, number, number | null, number | null][] = [1, 2, 3, 4, 5].map((d) => [d, 480, 1020, 720, 750]);
  hoursA.push([6, 480, 780, null, null]);
  const a = insertTenant(db, { slug: 'apex-opony', name: 'APEX OPONY', city: 'Jastrzębie-Zdrój', address: 'ul. Testowa 1', phone: '1', theme: {}, stations: 3, priceFactorPct: 100, hours: hoursA }, 'demo', 'PREMIUM');
  const b = insertTenant(db, { slug: 'oponex', name: 'OPONEX', city: 'Rybnik', address: 'ul. Inna 2', phone: '2', theme: {}, stations: 2, priceFactorPct: 110, hours: [[1, 540, 1080, null, null], [2, 540, 1080, null, null]] }, 'trial', 'PRO');
  const users = {
    admin: createUser(db, { tenant_id: null, email: 'admin@t.pl', name: 'Admin', role: 'superadmin', password: PW }),
    ownerA: createUser(db, { tenant_id: a, email: 'owner@a.pl', name: 'Owner A', role: 'owner', password: PW }),
    recA: createUser(db, { tenant_id: a, email: 'rec@a.pl', name: 'Rec A', role: 'reception', password: PW }),
    mechA: createUser(db, { tenant_id: a, email: 'mech@a.pl', name: 'Mech A', role: 'mechanic', password: PW }),
    ownerB: createUser(db, { tenant_id: b, email: 'owner@b.pl', name: 'Owner B', role: 'owner', password: PW }),
  };
  return { db, path, a: TenantScope.byId(db, a)!, b: TenantScope.byId(db, b)!, users };
}

export const Q = { service: 'tire_change', vehicle: 'car', rim: 'alloy' as const, rimSize: 17, wheels: 4 };
export const CUST = (n = 1) => ({ name: 'Jan Testowy ' + n, phone: String(600000000 + n), plate: 'SJZ ' + (10000 + n), acceptTerms: true });

export type Ctx = ReturnType<typeof setup>;
export type { DB };
