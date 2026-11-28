# Master Logs: architecture and walkthrough

This document covers how the prototype works today, what it would look like in production, and how it answers the walkthrough questions in brief §3.11. Statements marked **verified** were observed against a real development store on Admin API `2026-10`.

---

## 1. Prototype (what runs today)

```mermaid
flowchart LR
  subgraph Stores["Connected Shopify stores (tenants)"]
    S1[Store A]
    S2[Store B ...]
  end
  CI[CI/CD pipeline<br/>e.g. GitHub Actions<br/>after shopify theme push]

  S1 -- "webhooks: products/*, collections/*<br/>(discounts/*, themes/* if scopes granted)" --> IN
  S2 --> IN
  CI -- "deployment event<br/>X-Signature-256 HMAC" --> DEP

  subgraph API["Master Logs service (Node.js + Express)"]
    IN["POST /api/webhooks/shopify<br/>1. store from X-Shopify-Shop-Domain<br/>2. HMAC with that store's secret<br/>3. dedup insert<br/>4. 200 OK"]
    DEP["POST /api/webhooks/deploy"]
    Q[("event_deliveries<br/>queue + delivery log<br/>UNIQUE(store, source, event_id)")]
    W["Worker<br/>normalise → classify → diff vs snapshot<br/>→ resolve actor → activity<br/>retry with backoff → dead-letter"]
    DB[("activities<br/>resource_snapshots<br/>stores (encrypted creds)")]
    D["Dashboard + REST API<br/>filters · search · detail · CSV · SSE live<br/>tenant-scoped API keys"]
  end

  EV["Shopify Events API<br/>(actor attribution)"]

  IN --> Q
  DEP --> Q
  Q --> W
  W <-- "events(query: subject_type + created_at window)" --> EV
  W --> DB
  DB --> D
```

| Layer | Prototype | Production |
|---|---|---|
| Store onboarding | `POST /api/stores/connect` with Dev Dashboard app credentials (client credentials grant), verified with a `shop` query, subscriptions created automatically from the granted scopes | Public app with an OAuth install flow (or Shopify managed install), `shopify.app.toml` declaring webhook subscriptions, and the `app/uninstalled` webhook marking the store disconnected |
| Ingestion | Express endpoint, raw-body HMAC, dedup insert, fast 200 | Same logic behind a load balancer. Optionally Shopify's **EventBridge / Pub/Sub** delivery to remove the public HTTP endpoint entirely |
| Queue | `event_deliveries` table (status, attempts, next_attempt_at) polled by an in-process worker | SQS / Pub/Sub / Kafka with a dead-letter queue. Workers scale horizontally. Outbox/inbox tables kept for audit |
| Storage | SQLite (`node:sqlite`) | PostgreSQL: `activities` partitioned by month, indexes on `(store_id, event_timestamp_utc)`, GIN on JSONB diffs. Cold data archived to object storage (Parquet) |
| Dashboard | Static vanilla JS + REST + SSE, API keys scoped to stores | SSO (OIDC), roles (admin / auditor / store viewer), row-level security by `store_id` |
| Secrets | AES-256-GCM with `MASTER_KEY` | KMS / Secrets Manager. The DB stores only a secret reference |

---

## 2. Data model

| Table | Purpose | Key fields |
|---|---|---|
| `stores` | tenants | `shop_domain` (unique), `store_name`, `installation_status` (active / disconnected / error), `credentials_encrypted` (token reference), `granted_scopes`, `webhook_topics`, `connected_at`, `disconnected_at` |
| `event_deliveries` | inbox + queue + delivery log | `store_id`, `source` (shopify_webhook / ci_cd), `topic`, `event_id`, `delivery_id`, `triggered_at`, `received_at`, `payload`, `status` (pending / processing / processed / dead), `attempts`, `next_attempt_at`, `duplicate_count`, `last_error`. **UNIQUE (store_id, source, event_id)** |
| `activities` | normalised audit records | `store_id`, `delivery_id` (unique), `source_event_id`, `category`, `action`, `resource_type`, `resource_id`, `resource_name`, `description`, `actor_type` (staff / app / deployment / unknown), `actor_id`, `actor_name`, `actor_source`, `source_surface`, `changed_fields`, `previous_values`, `updated_values`, `diff_status`, `flags`, `event_timestamp_utc`, `received_at_utc`, `processed_at_utc` |
| `resource_snapshots` | last known state per resource, the source of "before" values | `(store_id, resource_type, resource_id)` PK, `fields`, `source_updated_at` |

**Why SQLite in the prototype and PostgreSQL in production:** the data is relational (stores → deliveries → activities) and is mostly queried by filters and time ranges, which suits SQL with composite indexes. JSON columns cover the variable diff payloads. SQLite needs no server for a reviewer to run. Postgres adds concurrency, partitioning, row-level security and JSONB indexing. MongoDB would also work for the payloads, but cross-store reporting, uniqueness constraints and transactions are simpler in Postgres.

All timestamps are stored as UTC ISO-8601. They're converted to `Asia/Kolkata` only for display (dashboard, CSV `event_time_ist` column).

---

## 3. Processing pipeline

1. **Verify:** `X-Shopify-Hmac-Sha256` = base64(HMAC-SHA256(raw body, the store's app secret)), compared in constant time. Unknown or disconnected store → 401. Deployment events use `X-Signature-256: sha256=<hex>` with a pipeline secret.
2. **Deduplicate:** `X-Shopify-Event-Id` (the same on every retry of an event) is the dedup key. A second delivery increments `duplicate_count` and returns 200 without new work.
3. **Queue:** the row is `pending` with `next_attempt_at = now + 4s`. The delay gives the Events API time to record the matching event.
4. **Normalise:** topic → `category / action / resource_type`. Payload → a flat map of tracked fields (product: title, status, vendor, type, handle, tags, description, and per variant title, price, compare-at, SKU, inventory quantity; collection: title, handle, description, sort order, published_at, rules).
5. **Diff:** compare against `resource_snapshots` (see §5).
6. **Attribute the actor:** see §4.
7. **Persist** the activity (unique per delivery, so processing is idempotent even if a worker crashes after inserting), push it to SSE listeners, and mark the delivery `processed`.
8. **Failure:** transient errors (Events API down, throttled) → retry at 2s, 4s, 8s, 16s. After 5 attempts, or immediately for a permanent error (unsupported topic, bad payload) → `dead`. Dead deliveries are listed at `GET /api/deliveries?status=dead` and can be requeued with `POST /api/deliveries/:id/retry`. Rows stuck in `processing` after a crash are reset to `pending` on startup.

---

## 4. Actor attribution: what is and isn't knowable

Resource webhooks **never** say who made a change. The system therefore:

1. Queries the Events API for the same subject type within ±2 minutes of the change (`created_at` filter), then keeps only events whose **`subjectId` equals the resource GID** and whose action fits (`create` ↔ created, `destroy` ↔ deleted, anything else ↔ updated).
2. Maps the closest match:
   - `attributeToApp` or `author == appTitle` → **app** (name = `appTitle`, id = `api_client_id` from `arguments`)
   - `attributeToUser` → **staff** (name = `author` when present)
   - an `author` without either flag → kept as a name with type **unknown** (e.g. "Shopify Test Data"). The type isn't guessed.
3. If nothing matches → **unknown**, with the reason stored in `actor_source` and shown in the UI ("Unknown / not supplied by event source"). Such rows get the `unknown_actor` flag.

**Verified findings (2026-10, dev store):**

| Finding | Consequence |
|---|---|
| Events exist for `create`, `destroy`, `published`, `status_changed` on products and collections | creates, deletes, publishing and status changes **are** attributed (e.g. "Product manager api", app id 453180260353) |
| **No event is recorded for ordinary edits** (title, price, tags, collection rename) | edits show **Unknown**, with the reason. This is a platform limitation, not a bug |
| The `subject_id:` search filter is **ignored**. Results include other resources | without the in-code `subjectId` check, an event from another product could be misattributed. The check is implemented |
| `author` carries the app or system name ("Product manager api", "Shopify Test Data") | used as the display name |

**Closing the gap (proposed):**
- **Own tools:** custom app instrumentation. Our Part 2 API can send an `X-Actor` header or a direct audit event (`actor_type: integration`, user from our own auth) to the Master Logs API before calling Shopify, then correlate it with the webhook by resource id and time. That's exact attribution for changes we make ourselves.
- **Staff edits in Shopify Admin:** Shopify doesn't expose per-edit staff identity to apps. Options are Shopify Plus **audit/activity export** where available, restricting high-risk changes to an internal tool that records the user, and process controls (approval workflow). The system must keep showing "Unknown" rather than assuming the store owner.
- **Collaborators** appear like staff in Admin but aren't listed by the staff API, so the same limitation applies.

---

## 5. Before/after values

| Situation | `diff_status` | Shown |
|---|---|---|
| Create | `created` | all tracked fields as "after" |
| Update, snapshot exists | `full` | field-level before → after (verified: `title`, `variant price`, `inventory_quantity`) |
| First update ever seen for a resource | `no_prior_snapshot` | after values only, with an explanation |
| Webhook fired but no tracked field changed (metafields, images…) | `no_field_changes` | explanation |
| Event older than the stored state (out of order) | `out_of_order` | logged and flagged. The snapshot isn't overwritten |
| Delete | `deleted` | "before" taken from the snapshot (delete payloads carry only an ID), and the resource name is restored |
| Delete of a never-seen resource, deployments | `not_supplied` | explanation |

**Supplement for the first-update gap:** a baseline sync at connect time (bulk operation exporting products and collections into `resource_snapshots`), plus a nightly reconciliation job that also catches webhooks Shopify failed to deliver.

---

## 6. Themes and code: three different paths

| Path | Event source | What can be known |
|---|---|---|
| **Theme editor** (customiser settings, sections) | `themes/update` webhook (needs `read_themes`) | which theme changed and when. **Not** which settings or files changed, and no actor |
| **Theme files via Admin code editor or API** | `themes/update`. Optionally re-read changed assets via `theme.files` and hash them for a diff | file-level change detection is possible by polling and hashing. Full history isn't provided |
| **Git / CI/CD deployment** | pipeline webhook → `POST /api/webhooks/deploy` (**implemented**, simulated with `npm run deploy:simulate`) | repository, branch, commit SHA, commit author, files changed, pipeline run, target store and theme. The full diff lives in Git (linked, not copied) |

Deployments are flagged when they fall **outside the approved window** (`DEPLOY_WINDOW`, IST). A production pipeline step would be:
```yaml
- run: shopify theme push --theme $THEME_ID --store $STORE
- run: |
    BODY=$(jq -n --arg sha "$GITHUB_SHA" ... '{deployment_id: env.GITHUB_RUN_ID, ...}')
    SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$MASTER_LOGS_SECRET" | cut -d' ' -f2)"
    curl -fsS -X POST "$MASTER_LOGS_URL/api/webhooks/deploy" -H "X-Signature-256: $SIG" -H 'Content-Type: application/json' -d "$BODY"
```

---

## 7. Coverage matrix

| Category | Prototype | Source | Notes |
|---|---|---|---|
| Products: create / update / delete, price, variant, inventory qty | ✅ implemented, verified | webhooks + Events API | edit actor unknown (platform) |
| Collections: create / update / delete | ✅ implemented, verified | webhooks + Events API | rule changes appear in `rules` when present in the payload |
| Themes and code: deployments | ✅ implemented (simulated pipeline) | CI/CD webhook | |
| Themes: create / publish / update / delete | ⚙️ implemented, needs `read_themes` | `themes/*` webhooks | no file-level detail |
| Discounts: create / update / delete | ⚙️ implemented, needs `read_discounts` | `discounts/*` webhooks | payload is minimal (title, status) |
| Pages, blogs, articles | 📝 proposed | no webhook topics in this API version | poll `pages`/`articles` by `updated_at`, plus the Events API |
| Navigation (menus) | 📝 proposed | no webhook | periodic snapshot of `menus` and diff |
| Store settings | 📝 partial | `shop/update` webhook | which setting changed isn't specified |
| Staff and access | ❌ not observable | not exposed to apps (non-Plus) | |
| Apps installed / removed | 📝 partial | `app/uninstalled` for *this* app only | other apps aren't visible |
| Every admin action | ❌ | | 100% coverage is not possible |

---

## 8. Walkthrough answers (brief §3.11)

**1. Onboard, authenticate and disconnect stores securely?**
Each store is registered with credentials that are verified immediately (token exchange plus a `shop` query) and stored encrypted (AES-256-GCM, a KMS reference in production). Subscriptions are derived from the *granted* scopes, not assumed. Webhooks are verified with that store's secret, so one tenant can't forge another's events. Disconnect deletes our subscriptions, wipes the credentials, drops the cached token, and keeps history according to the retention policy. In production, `app/uninstalled` triggers the same automatically.

**2. Verify, deduplicate and process deliveries?**
Raw-body HMAC with a constant-time compare → dedup on `X-Shopify-Event-Id` enforced by a UNIQUE constraint (race-safe) → 200 within milliseconds → async worker. Activities are unique per delivery, so a reprocessed delivery can't create a second record.

**3. Late or out-of-order events?**
Event time (`updated_at` / `X-Shopify-Triggered-At`) is stored separately from `received_at`. The dashboard sorts by event time and shows the ingestion delay. Snapshots only move forward. An older event is logged with `out_of_order` and never overwrites newer state. Missing deliveries are caught by reconciliation (proposed).

**4. Actor when the webhook has none?**
Correlate with the Events API on the exact subject and time window (§4). Otherwise it's explicitly **Unknown**, with the reason, and the store owner is never assumed. Exact attribution for our own tools comes from instrumentation.

**5. Git/CI vs Shopify Admin theme changes?**
They're separate sources (§6). Admin and editor changes come from `themes/*` webhooks (what and when, not who or which lines). Code deployments come from the signed pipeline webhook (commit, author, branch, files, target theme). Both land in the same `themes_code` category with a different `source_surface`, so they can be compared, and deployments outside the window are flagged.

**6. Scaling to more stores and events?**
Ingestion is stateless and only does verify + insert, so it scales horizontally behind a load balancer (or moves to EventBridge/Pub/Sub delivery). Processing runs on queue consumers partitioned by `store_id`, which keeps per-store order where it matters and isolates noisy stores. Events API calls are rate-limited per store and cached by time window. Postgres gets monthly partitions, composite indexes matching the dashboard filters, and cursor (keyset) pagination on `(event_timestamp_utc, id)` instead of OFFSET. Old partitions are archived. The dashboard summary moves to pre-aggregated counters.

**7. Retention and access?**
- Activities: 12 months online (`RETENTION_DAYS`, purged daily), then archived for 7 years if compliance requires it. Raw payloads: 90 days. Delivery logs: 30 days.
- Personal data: the subscribed topics carry product and collection data, not customer data. Actor names are staff or app names, kept for accountability and removed or pseudonymised on staff-removal requests. Commit author emails aren't stored (only the handle).
- Access: least privilege. Store viewers see and export only their stores (enforced in every query, and other tenants' IDs return 404). Only admins can connect or disconnect stores or see and requeue dead letters. In production, export would be limited to an auditor role and each export would itself be audit-logged.
