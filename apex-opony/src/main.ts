import { openDb } from './db.ts';
import { createApp } from './server.ts';
import { seedDemo, seedStorage, seedMarket } from './seed.ts';
import { randomToken } from './security.ts';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';

// Konfiguracja wyłącznie ze zmiennych środowiskowych (patrz .env.example).
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = process.env.DATABASE_PATH ?? join(root, 'data', 'apex.db');
mkdirSync(dirname(dbPath), { recursive: true });
const db = openDb(dbPath);

const cmd = process.argv[2];
if (cmd === 'seed') {
  const password = process.env.SEED_PASSWORD || randomToken(12);
  const r = seedDemo(db, { password });
  console.log('Dane demonstracyjne utworzone (wszystkie fikcyjne).');
  console.log('Loginy:', r.logins.join(', '));
  if (!process.env.SEED_PASSWORD) console.log('Wspólne hasło demo (zapisz je, nie jest nigdzie przechowywane):', password);
  process.exit(0);
}

if (cmd === 'seed-market') {
  console.log('Porównywarka demo:', seedMarket(db).join(', ') || 'bez zmian (już była)');
  process.exit(0);
}
if (cmd === 'seed-storage') {
  console.log('Przechowalnia demo:', seedStorage(db).join(', ') || 'bez zmian (już była)');
  process.exit(0);
}

const port = Number(process.env.PORT ?? 3000);
createApp({ db, publicDir: join(root, 'public'), secureCookies: process.env.COOKIE_SECURE === '1' })
  .listen(port, () => console.log(`APEX OPONY działa na http://localhost:${port}`));
