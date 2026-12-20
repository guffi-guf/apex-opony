import type { DB } from './db.ts';
import { nowIso } from './db.ts';
import type { PriceBook } from './pricing.ts';
import type { Closure, DayHours, Station } from './availability.ts';

export interface TenantRow {
  id: string; slug: string; name: string; city: string; address: string; phone: string;
  theme_json: string; status: string; plan: string; slot_minutes: number; storage_prep_minutes: number;
  lat?: number | null; lng?: number | null; listed?: number; about?: string;
}

/**
 * Jedyna droga do danych firmy. Każde zapytanie ma wpisany tenant_id z konstruktora,
 * którego nie da się podmienić parametrem z żądania. Firma A nie widzi danych firmy B.
 */
export class TenantScope {
  readonly t: TenantRow;
  private db: DB;
  constructor(db: DB, tenant: TenantRow) { this.db = db; this.t = tenant; }
  get id() { return this.t.id; }

  static bySlug(db: DB, slug: string): TenantScope | null {
    const t = db.prepare(`SELECT * FROM tenants WHERE slug = ? AND status != 'suspended'`).get(slug) as TenantRow | undefined;
    return t ? new TenantScope(db, t) : null;
  }
  static byId(db: DB, id: string): TenantScope | null {
    const t = db.prepare(`SELECT * FROM tenants WHERE id = ? AND status != 'suspended'`).get(id) as TenantRow | undefined;
    return t ? new TenantScope(db, t) : null;
  }

  // Pierwszy parametr każdego zapytania to zawsze tenant_id tej firmy.
  all<T>(sql: string, ...p: any[]): T[] { return this.db.prepare(sql).all(this.id, ...p) as T[]; }
  one<T>(sql: string, ...p: any[]): T | undefined { return this.db.prepare(sql).get(this.id, ...p) as T | undefined; }
  run(sql: string, ...p: any[]) { return this.db.prepare(sql).run(this.id, ...p); }

  priceBook(): PriceBook {
    return {
      services: this.all(`SELECT * FROM services WHERE tenant_id = ? AND active = 1 ORDER BY sort`),
      rimPrices: this.all(`SELECT service_code, rim, size, price_set_gr FROM rim_prices WHERE tenant_id = ?`),
      vehicleTypes: this.all(`SELECT code, label, factor_pct, extra_minutes FROM vehicle_types WHERE tenant_id = ? ORDER BY sort`),
      surcharges: this.all(`SELECT code, label, amount_gr, per_wheel, minutes, kind FROM surcharges WHERE tenant_id = ?`),
      discounts: this.all(`SELECT code, kind, value, valid_from, valid_to, active FROM discounts WHERE tenant_id = ?`),
    };
  }
  stations(): Station[] { return this.all(`SELECT id, name FROM stations WHERE tenant_id = ? AND active = 1 ORDER BY sort`); }
  hours(dow: number): DayHours | null {
    return this.one<DayHours>(`SELECT open_min, close_min, break_start, break_end FROM opening_hours WHERE tenant_id = ? AND dow = ?`, dow) ?? null;
  }
  allHours(): (DayHours & { dow: number })[] { return this.all(`SELECT * FROM opening_hours WHERE tenant_id = ? ORDER BY dow`); }
  closures(date: string): Closure[] {
    return this.all(`SELECT station_id, start_min, end_min FROM closures WHERE tenant_id = ? AND date = ?`, date);
  }
  taken(date: string, ignoreBooking?: string): Set<string> {
    const rows = this.all<{ station_id: string; slot_min: number }>(
      `SELECT station_id, slot_min FROM booking_slots WHERE tenant_id = ? AND date = ? AND booking_id != ?`, date, ignoreBooking ?? '');
    return new Set(rows.map((r) => `${r.station_id}|${r.slot_min}`));
  }

  // --- klienci i pojazdy ---
  upsertCustomer(c: { id: string; name: string; phone: string; email: string; marketing_consent: number; source: string }): string {
    const ex = this.one<{ id: string }>(`SELECT id FROM customers WHERE tenant_id = ? AND phone = ?`, c.phone);
    if (ex) {
      this.db.prepare(`UPDATE customers SET name = ?, email = CASE WHEN ? != '' THEN ? ELSE email END,
        marketing_consent = ? WHERE tenant_id = ? AND id = ?`).run(c.name, c.email, c.email, c.marketing_consent, this.id, ex.id);
      return ex.id;
    }
    this.db.prepare(`INSERT INTO customers (id, tenant_id, name, phone, email, marketing_consent, source, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(c.id, this.id, c.name, c.phone, c.email, c.marketing_consent, c.source, nowIso());
    return c.id;
  }
  upsertVehicle(v: { id: string; customer_id: string; plate: string; make: string; model: string; type: string }): string {
    const ex = this.one<{ id: string }>(`SELECT id FROM vehicles WHERE tenant_id = ? AND plate = ?`, v.plate);
    if (ex) {
      this.db.prepare(`UPDATE vehicles SET customer_id = ?, make = ?, model = ?, type = ? WHERE tenant_id = ? AND id = ?`)
        .run(v.customer_id, v.make, v.model, v.type, this.id, ex.id);
      return ex.id;
    }
    this.db.prepare(`INSERT INTO vehicles (id, tenant_id, customer_id, plate, make, model, type) VALUES (?,?,?,?,?,?,?)`)
      .run(v.id, this.id, v.customer_id, v.plate, v.make, v.model, v.type);
    return v.id;
  }

  // --- rezerwacje ---
  nextNumber(period: string): string {
    const r = this.one<{ seq: number }>(`SELECT seq FROM booking_counters WHERE tenant_id = ? AND period = ?`, period);
    const seq = (r?.seq ?? 0) + 1;
    this.db.prepare(`INSERT INTO booking_counters (tenant_id, period, seq) VALUES (?,?,?)
      ON CONFLICT (tenant_id, period) DO UPDATE SET seq = excluded.seq`).run(this.id, period, seq);
    const prefix = this.t.slug.replace(/[^a-z]/gi, '').slice(0, 2).toUpperCase();
    return `${prefix}-${period}-${String(seq).padStart(4, '0')}`;
  }
  insertBooking(b: Record<string, any>) {
    this.db.prepare(`INSERT INTO bookings (id, tenant_id, number, customer_id, vehicle_id, station_id, date, start_min, end_min,
      status, service_code, quote_json, total_gr, manage_token_hash, source, notes, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      b.id, this.id, b.number, b.customer_id, b.vehicle_id, b.station_id, b.date, b.start_min, b.end_min,
      b.status, b.service_code, b.quote_json, b.total_gr, b.manage_token_hash, b.source, b.notes, b.created_at, b.created_at);
  }
  /** Rzuca błąd UNIQUE/PRIMARY KEY, jeśli ktoś zajął choć jeden kawałek czasu. */
  insertSlots(bookingId: string, stationId: string, date: string, slots: number[]) {
    const st = this.db.prepare(`INSERT INTO booking_slots (tenant_id, station_id, date, slot_min, booking_id) VALUES (?,?,?,?,?)`);
    for (const m of slots) st.run(this.id, stationId, date, m, bookingId);
  }
  deleteSlots(bookingId: string) {
    this.db.prepare(`DELETE FROM booking_slots WHERE tenant_id = ? AND booking_id = ?`).run(this.id, bookingId);
  }
  bookingById(id: string) { return this.one<any>(`SELECT * FROM bookings WHERE tenant_id = ? AND id = ?`, id); }
  bookingByTokenHash(h: string) { return this.one<any>(`SELECT * FROM bookings WHERE tenant_id = ? AND manage_token_hash = ?`, h); }
  updateBooking(id: string, f: { status?: string; station_id?: string; date?: string; start_min?: number; end_min?: number }) {
    const cur = this.bookingById(id);
    if (!cur) throw new Error('Brak rezerwacji');
    const n = { ...cur, ...f };
    this.db.prepare(`UPDATE bookings SET status = ?, station_id = ?, date = ?, start_min = ?, end_min = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ?`).run(n.status, n.station_id, n.date, n.start_min, n.end_min, nowIso(), this.id, id);
  }
  listBookings(date: string) {
    return this.all<any>(`SELECT b.id, b.number, b.date, b.start_min, b.end_min, b.status, b.station_id, b.service_code, b.total_gr,
      c.name AS customer, c.phone, v.plate, v.make, v.model
      FROM bookings b JOIN customers c ON c.id = b.customer_id JOIN vehicles v ON v.id = b.vehicle_id
      WHERE b.tenant_id = ? AND b.date = ? ORDER BY b.start_min, b.station_id`, date);
  }
  listCustomers(q = '', limit = 100) {
    const like = '%' + q.toLowerCase() + '%';
    return this.all<any>(`SELECT c.id, c.name, c.phone, c.email, c.marketing_consent, c.source,
      (SELECT COUNT(*) FROM bookings b WHERE b.tenant_id = c.tenant_id AND b.customer_id = c.id) AS visits,
      (SELECT GROUP_CONCAT(plate, ', ') FROM vehicles v WHERE v.tenant_id = c.tenant_id AND v.customer_id = c.id) AS plates
      FROM customers c WHERE c.tenant_id = ? AND (lower(c.name) LIKE ? OR c.phone LIKE ?) ORDER BY c.name LIMIT ?`, like, like, limit);
  }
  stats() {
    return {
      customers: (this.one<any>(`SELECT COUNT(*) n FROM customers WHERE tenant_id = ?`)!).n,
      vehicles: (this.one<any>(`SELECT COUNT(*) n FROM vehicles WHERE tenant_id = ?`)!).n,
      bookings: (this.one<any>(`SELECT COUNT(*) n FROM bookings WHERE tenant_id = ?`)!).n,
    };
  }
  audit(userId: string | null, action: string, entity: string, entityId: string | null, data: unknown = {}) {
    this.db.prepare(`INSERT INTO audit_log (tenant_id, user_id, action, entity, entity_id, data_json, at) VALUES (?,?,?,?,?,?,?)`)
      .run(this.id, userId, action, entity, entityId, JSON.stringify(data), nowIso());
  }
}
