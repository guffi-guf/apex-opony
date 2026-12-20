import { DatabaseSync } from 'node:sqlite';

// Schemat multi-tenant. Każda tabela z danymi firmy ma kolumnę tenant_id,
// a każde zapytanie warstwy danych filtruje po niej (src/tenant.ts).
// Przy przejściu na PostgreSQL te same tabele + Row Level Security.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE tenants (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    city TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    theme_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL CHECK (status IN ('demo','trial','active','suspended')),
    plan TEXT NOT NULL DEFAULT 'BASIC' CHECK (plan IN ('BASIC','PRO','PREMIUM')),
    slot_minutes INTEGER NOT NULL DEFAULT 15,
    storage_prep_minutes INTEGER NOT NULL DEFAULT 120,
    created_at TEXT NOT NULL
  );
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    tenant_id TEXT REFERENCES tenants(id),
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('superadmin','owner','manager','reception','mechanic','storekeeper')),
    pass_hash TEXT NOT NULL,
    totp_secret TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    CHECK ((role = 'superadmin') = (tenant_id IS NULL))
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE stations (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX stations_t ON stations(tenant_id);
  CREATE TABLE opening_hours (
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    dow INTEGER NOT NULL CHECK (dow BETWEEN 0 AND 6),
    open_min INTEGER NOT NULL,
    close_min INTEGER NOT NULL,
    break_start INTEGER,
    break_end INTEGER,
    PRIMARY KEY (tenant_id, dow),
    CHECK (close_min > open_min)
  );
  CREATE TABLE closures (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    date TEXT NOT NULL,
    station_id TEXT REFERENCES stations(id),
    start_min INTEGER NOT NULL DEFAULT 0,
    end_min INTEGER NOT NULL DEFAULT 1440,
    reason TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX closures_td ON closures(tenant_id, date);
  CREATE TABLE services (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    pricing TEXT NOT NULL CHECK (pricing IN ('rim','per_wheel','flat')),
    flat_price_gr INTEGER NOT NULL DEFAULT 0,
    per_wheel_price_gr INTEGER NOT NULL DEFAULT 0,
    base_minutes INTEGER NOT NULL,
    per_wheel_minutes INTEGER NOT NULL DEFAULT 0,
    storage_pickup INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0,
    UNIQUE (tenant_id, code)
  );
  CREATE TABLE rim_prices (
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    service_code TEXT NOT NULL,
    rim TEXT NOT NULL CHECK (rim IN ('steel','alloy')),
    size INTEGER NOT NULL,
    price_set_gr INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, service_code, rim, size)
  );
  CREATE TABLE vehicle_types (
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    code TEXT NOT NULL,
    label TEXT NOT NULL,
    factor_pct INTEGER NOT NULL DEFAULT 100,
    extra_minutes INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, code)
  );
  CREATE TABLE surcharges (
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    code TEXT NOT NULL,
    label TEXT NOT NULL,
    amount_gr INTEGER NOT NULL,
    per_wheel INTEGER NOT NULL DEFAULT 1,
    minutes INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'option' CHECK (kind IN ('option','extra')),
    PRIMARY KEY (tenant_id, code)
  );
  CREATE TABLE discounts (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    code TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pct','amount')),
    value INTEGER NOT NULL,
    valid_from TEXT,
    valid_to TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, code)
  );
  CREATE TABLE customers (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    marketing_consent INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'strona',
    created_at TEXT NOT NULL,
    UNIQUE (tenant_id, phone)
  );
  CREATE TABLE vehicles (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),
    plate TEXT NOT NULL,
    make TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL DEFAULT 'car',
    UNIQUE (tenant_id, plate)
  );
  CREATE TABLE bookings (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    number TEXT NOT NULL,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    vehicle_id TEXT NOT NULL REFERENCES vehicles(id),
    station_id TEXT NOT NULL REFERENCES stations(id),
    date TEXT NOT NULL,
    start_min INTEGER NOT NULL,
    end_min INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('new','pending','confirmed','arrived','in_progress','ready','done','cancelled','no_show')),
    service_code TEXT NOT NULL,
    quote_json TEXT NOT NULL,
    total_gr INTEGER NOT NULL,
    manage_token_hash TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL DEFAULT 'strona',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, number)
  );
  CREATE INDEX bookings_td ON bookings(tenant_id, date);
  -- Zabezpieczenie przed podwójną rezerwacją na poziomie bazy:
  -- każdy zajęty kawałek czasu stanowiska to osobny wiersz z kluczem głównym.
  CREATE TABLE booking_slots (
    tenant_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    date TEXT NOT NULL,
    slot_min INTEGER NOT NULL,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    PRIMARY KEY (tenant_id, station_id, date, slot_min)
  );
  CREATE TABLE booking_counters (
    tenant_id TEXT NOT NULL,
    period TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, period)
  );
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT,
    user_id TEXT,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT,
    data_json TEXT NOT NULL DEFAULT '{}',
    at TEXT NOT NULL
  );
  CREATE INDEX audit_t ON audit_log(tenant_id, at);
  `,
  `
  ALTER TABLE bookings ADD COLUMN employee_id TEXT REFERENCES users(id);
  CREATE TABLE waitlist (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    service_code TEXT NOT NULL DEFAULT '',
    date_from TEXT NOT NULL,
    date_to TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('waiting','notified','booked','removed')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX waitlist_t ON waitlist(tenant_id, status);
  -- Wiadomości do klientów. W trybie demo nic nie jest wysyłane, tylko zapisywane.
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    channel TEXT NOT NULL CHECK (channel IN ('sms','email','push')),
    recipient TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('demo','queued','sent','failed')),
    cost_gr INTEGER NOT NULL DEFAULT 0,
    booking_id TEXT,
    waitlist_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX notifications_t ON notifications(tenant_id, created_at);
  `,
  `
  -- Etap 5: przechowalnia opon. Miejsce = regał / półka / pozycja, np. A-2-3.
  CREATE TABLE storage_locations (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    code TEXT NOT NULL,
    rack TEXT NOT NULL,
    shelf INTEGER NOT NULL,
    pos INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    UNIQUE (tenant_id, code)
  );
  CREATE TABLE tire_sets (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    number TEXT NOT NULL,
    qr_token TEXT NOT NULL UNIQUE,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    vehicle_id TEXT REFERENCES vehicles(id),
    season TEXT NOT NULL CHECK (season IN ('summer','winter','allseason')),
    brand TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    size TEXT NOT NULL,
    dot TEXT NOT NULL DEFAULT '',
    tread_mm REAL,
    qty INTEGER NOT NULL DEFAULT 4 CHECK (qty BETWEEN 1 AND 8),
    rims TEXT NOT NULL DEFAULT 'none' CHECK (rims IN ('none','steel','alloy')),
    condition TEXT NOT NULL DEFAULT 'good' CHECK (condition IN ('good','worn','replace')),
    notes TEXT NOT NULL DEFAULT '',
    location_id TEXT REFERENCES storage_locations(id),
    status TEXT NOT NULL CHECK (status IN ('stored','prepared','released')),
    fee_gr INTEGER NOT NULL DEFAULT 0,
    paid INTEGER NOT NULL DEFAULT 0,
    stored_at TEXT NOT NULL,
    paid_until TEXT NOT NULL,
    released_at TEXT,
    booking_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, number)
  );
  CREATE INDEX tire_sets_t ON tire_sets(tenant_id, status);
  CREATE INDEX tire_sets_c ON tire_sets(tenant_id, customer_id);
  -- Jedno miejsce = jeden komplet. Baza nie pozwoli położyć dwóch kompletów w tym samym miejscu.
  CREATE UNIQUE INDEX tire_sets_loc ON tire_sets(tenant_id, location_id) WHERE status != 'released' AND location_id IS NOT NULL;
  CREATE TABLE storage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    set_id TEXT NOT NULL REFERENCES tire_sets(id),
    kind TEXT NOT NULL CHECK (kind IN ('in','move','prepare','unprepare','out','edit','paid','remind')),
    from_code TEXT,
    to_code TEXT,
    user_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL
  );
  CREATE INDEX storage_events_s ON storage_events(tenant_id, set_id);
  ALTER TABLE notifications ADD COLUMN set_id TEXT;
  `,
  `
  -- Porównywarka: położenie warsztatu i zgoda na pokazywanie w wynikach.
  ALTER TABLE tenants ADD COLUMN lat REAL;
  ALTER TABLE tenants ADD COLUMN lng REAL;
  ALTER TABLE tenants ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tenants ADD COLUMN about TEXT NOT NULL DEFAULT '';
  CREATE INDEX bookings_src ON bookings(tenant_id, source, created_at);
  `,
];

export type DB = DatabaseSync;

export function openDb(path: string): DB {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
  const row = db.prepare('SELECT v FROM schema_version').get() as { v: number } | undefined;
  let v = row?.v ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (v) VALUES (0)').run();
  for (; v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]);
      db.prepare('UPDATE schema_version SET v = ?').run(v + 1);
    });
  }
  return db;
}

/** Transakcja z blokadą zapisu od początku (BEGIN IMMEDIATE). */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const nowIso = () => new Date().toISOString();
