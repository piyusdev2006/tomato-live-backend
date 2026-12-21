import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class Database {
  public readonly raw: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.raw = new DatabaseSync(dbPath);
    this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.migrate();
  }

  private migrate(): void {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role IN ('customer', 'restaurant', 'rider', 'admin')),
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        password_hash TEXT,
        lat REAL,
        lng REAL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 2 CHECK(capacity > 0),
        active_order_count INTEGER NOT NULL DEFAULT 0 CHECK(active_order_count >= 0),
        is_online INTEGER NOT NULL DEFAULT 0,
        lat REAL,
        lng REAL,
        last_ping_at INTEGER,
        updated_at INTEGER NOT NULL,
        CHECK(active_order_count <= capacity)
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        rider_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
        payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED')),
        items_json TEXT NOT NULL,
        total REAL NOT NULL CHECK(total >= 0),
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        idempotency_key TEXT,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        batched_with_order_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        eta_seconds INTEGER,
        cancel_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        accepted_at INTEGER,
        ready_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key
        ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider_id ON orders(rider_id);
      CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_orders_restaurant_id ON orders(restaurant_id);

      CREATE TABLE IF NOT EXISTS offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        rider_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
        distance_km REAL NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        responded_at INTEGER
      );

      -- Hard DB-level invariant: an order can NEVER have more than one ACCEPTED offer
      CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_accepted_per_order
        ON offers(order_id) WHERE status = 'ACCEPTED';
      -- Hard DB-level invariant: an order can have at most one active PENDING offer at a time
      CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_pending_per_order
        ON offers(order_id) WHERE status = 'PENDING';
      CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON offers(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_offers_expires_at ON offers(status, expires_at);

      CREATE TABLE IF NOT EXISTS payment_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT NOT NULL,
        amount REAL NOT NULL,
        raw_payload TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        actor_id TEXT,
        actor_role TEXT,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id, id);

      CREATE TABLE IF NOT EXISTS delay_classifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        summary TEXT NOT NULL,
        severity TEXT NOT NULL CHECK(severity IN ('LOW', 'MEDIUM', 'HIGH')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delay_classifications_order_id ON delay_classifications(order_id);
      CREATE INDEX IF NOT EXISTS idx_delay_classifications_reason ON delay_classifications(reason);
    `);
  }

  /**
   * Executes a synchronous unit of work inside a BEGIN IMMEDIATE transaction.
   * Serializes writers atomically so concurrent dispatch/accept calls cannot
   * double-assign an order or exceed rider capacity.
   */
  public withTransaction<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction already aborted
      }
      throw err;
    }
  }

  public close(): void {
    this.raw.close();
  }
}
