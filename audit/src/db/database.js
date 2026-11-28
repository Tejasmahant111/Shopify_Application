// SQLite schema for the Master Logs prototype (node:sqlite, no server needed).
// All timestamps are stored as UTC ISO-8601 strings and converted to IST only for display.
// Production would use PostgreSQL (see docs/ARCHITECTURE.md); the schema maps 1:1.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../data/audit.db');
const dbPath = process.env.DATABASE_PATH || defaultPath;
if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;

  -- Connected Shopify stores (tenants). Credentials are AES-256-GCM encrypted.
  CREATE TABLE IF NOT EXISTS stores (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_domain           TEXT NOT NULL UNIQUE,
    store_name            TEXT NOT NULL,
    installation_status   TEXT NOT NULL CHECK (installation_status IN ('active', 'disconnected', 'error')),
    credentials_encrypted TEXT,           -- token_reference: encrypted client id/secret (null after disconnect)
    granted_scopes        TEXT,           -- comma separated, as reported by Shopify
    webhook_topics        TEXT,           -- JSON array of subscribed topics
    connected_at          TEXT NOT NULL,
    disconnected_at       TEXT
  );

  -- Every inbound delivery (Shopify webhook or CI/CD event). Doubles as the work
  -- queue: the worker picks rows in 'pending' whose next_attempt_at has passed.
  CREATE TABLE IF NOT EXISTS event_deliveries (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id         INTEGER NOT NULL REFERENCES stores (id),
    source           TEXT NOT NULL,       -- 'shopify_webhook' | 'ci_cd'
    topic            TEXT NOT NULL,       -- e.g. products/update, deployment
    event_id         TEXT NOT NULL,       -- X-Shopify-Event-Id / deployment id (dedup key)
    delivery_id      TEXT,                -- X-Shopify-Webhook-Id of the first delivery
    triggered_at     TEXT,                -- X-Shopify-Triggered-At (event time per source)
    received_at      TEXT NOT NULL,
    payload          TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'processing', 'processed', 'dead')),
    attempts         INTEGER NOT NULL DEFAULT 0,
    next_attempt_at  TEXT NOT NULL,
    duplicate_count  INTEGER NOT NULL DEFAULT 0,
    last_error       TEXT,
    processed_at     TEXT,
    UNIQUE (store_id, source, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_deliveries_queue ON event_deliveries (status, next_attempt_at);

  -- Normalised, human-readable audit records shown in the dashboard.
  CREATE TABLE IF NOT EXISTS activities (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id            INTEGER NOT NULL REFERENCES stores (id),
    delivery_id         INTEGER NOT NULL UNIQUE REFERENCES event_deliveries (id),
    source_event_id     TEXT NOT NULL,
    category            TEXT NOT NULL,   -- products | collections | discounts | themes_code | ...
    action              TEXT NOT NULL,   -- created | updated | deleted | published | deployed
    resource_type       TEXT NOT NULL,
    resource_id         TEXT,
    resource_name       TEXT,
    description         TEXT NOT NULL,
    actor_type          TEXT NOT NULL CHECK (actor_type IN ('staff', 'app', 'deployment', 'unknown')),
    actor_id            TEXT,
    actor_name          TEXT,
    actor_source        TEXT NOT NULL,   -- where attribution came from, or why it is missing
    source_surface      TEXT NOT NULL,   -- 'Shopify webhook', 'CI/CD pipeline', ...
    changed_fields      TEXT,            -- JSON array
    previous_values     TEXT,            -- JSON object
    updated_values      TEXT,            -- JSON object
    diff_status         TEXT NOT NULL,   -- full | created | deleted | no_prior_snapshot | no_field_changes | out_of_order | not_supplied
    flags               TEXT,            -- JSON array, e.g. ["unknown_actor", "outside_deploy_window"]
    event_timestamp_utc TEXT,
    received_at_utc     TEXT NOT NULL,
    processed_at_utc    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_activities_store_time ON activities (store_id, event_timestamp_utc DESC);
  CREATE INDEX IF NOT EXISTS idx_activities_category ON activities (category, action);
  CREATE INDEX IF NOT EXISTS idx_activities_actor ON activities (actor_type);

  -- Last known state per resource: the source of "before" values, because
  -- Shopify update webhooks only contain the new state.
  CREATE TABLE IF NOT EXISTS resource_snapshots (
    store_id          INTEGER NOT NULL REFERENCES stores (id),
    resource_type     TEXT NOT NULL,
    resource_id       TEXT NOT NULL,
    resource_name     TEXT,
    fields            TEXT NOT NULL,     -- JSON of tracked fields
    source_updated_at TEXT,
    PRIMARY KEY (store_id, resource_type, resource_id)
  );
`);
