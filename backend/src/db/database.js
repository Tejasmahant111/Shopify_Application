// SQLite via Node's built-in `node:sqlite` module: no external database server
// or native dependency needed. The schema is created on startup (idempotent).

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../data/app.db');
const dbPath = process.env.DATABASE_PATH || defaultPath;
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;   -- readers don't block the writer
  PRAGMA busy_timeout = 5000;

  -- One row per Shopify EVENT (not per delivery attempt).
  -- event_id = X-Shopify-Event-Id, identical on every retry of the same event,
  -- so the UNIQUE constraint is what makes processing idempotent.
  CREATE TABLE IF NOT EXISTS webhook_events (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id            TEXT NOT NULL UNIQUE,
    webhook_id          TEXT,               -- X-Shopify-Webhook-Id of the first delivery
    topic               TEXT NOT NULL,
    shop_domain         TEXT NOT NULL,
    api_version         TEXT,
    resource_id         TEXT NOT NULL,      -- product GID
    resource_title      TEXT,
    resource_updated_at TEXT,               -- payload.updated_at, normalised to UTC
    triggered_at        TEXT,               -- X-Shopify-Triggered-At
    received_at         TEXT NOT NULL,
    delivery_count      INTEGER NOT NULL DEFAULT 1,
    last_delivery_at    TEXT NOT NULL,
    payload             TEXT NOT NULL       -- product JSON (contains no customer data)
  );
  CREATE INDEX IF NOT EXISTS idx_webhook_events_resource ON webhook_events (resource_id, received_at);

  -- The "business record": latest known state per product. Only moves forward in
  -- time, so a late/out-of-order delivery can never overwrite newer data.
  CREATE TABLE IF NOT EXISTS product_sync_state (
    product_id         TEXT PRIMARY KEY,
    title              TEXT,
    status             TEXT,
    vendor             TEXT,
    variants_count     INTEGER,
    shopify_updated_at TEXT NOT NULL,
    last_event_id      TEXT NOT NULL,
    synced_at          TEXT NOT NULL
  );
`);
