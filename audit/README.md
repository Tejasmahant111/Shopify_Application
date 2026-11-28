# Part 3: Master Logs (centralized Shopify activity and audit log)

A working prototype that connects **multiple Shopify stores**, ingests their change events, normalises and attributes them, and shows them in one dashboard with **IST** timestamps, filters, a detail view with field-level diffs, CSV export and live updates.

**Architecture, data model, coverage matrix and the §3.11 walkthrough answers are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).**

| | |
|---|---|
| Runtime | Node.js ≥ 22.5 (tested on 26.13). Express 5, zod. SQLite via built-in `node:sqlite` |
| Shopify | Admin GraphQL API `2026-10`. Webhooks (JSON) and the Events API |
| Event types implemented | products create/update/delete, collections create/update/delete, CI/CD theme deployments. themes/* and discounts/* are also wired, but need extra scopes |

---

## 1. What it does

```
Shopify stores ──webhooks──►  /api/webhooks/shopify ─┐ verify HMAC (per-store secret) → dedup → queue → 200
CI/CD pipeline ──signed────►  /api/webhooks/deploy  ─┘
                                        │ worker: normalise → classify → diff vs snapshot → actor lookup (Events API)
                                        ▼          retries + dead-letter
                              activities ─► dashboard / REST API / CSV / live SSE (tenant-scoped)
```

For every activity the dashboard answers:
| Question | Field |
|---|---|
| Which store? | store name and domain |
| What changed, on which resource? | category, action, resource name, ID and type, description, changed fields |
| Who or what did it? | actor type (**staff / app / deployment / unknown**), name, ID, and *how we know* (`actor_source`) |
| When (IST)? | event time in IST, received time, ingestion delay |
| Before and after? | field-level diff when the source allows it. Otherwise the reason it's unavailable |

**Verified on the dev store** (see `docs/sample-payloads/`):
- product create → **App: Product manager api (id 453180260353)**, diff `created`
- product update → full diff (`title`, `variant price`, `inventory_quantity` before → after), actor **Unknown** with the reason
- product delete → name and "before" values restored from the snapshot, **App** actor
- collection create (App) and rename (full diff `title`)
- CI/CD deployment → **Deployment** actor (pipeline and commit author), flagged *outside deploy window*

---

## 2. Setup

Prerequisites: a development store and a Dev Dashboard app installed on it with at least `read_products` (the Part 2 app works). Add `read_themes` and `read_discounts` to also capture theme and discount events.

```bash
cd audit
npm install
npm run setup                 # creates .env with generated MASTER_KEY, deploy secret and dashboard keys
cloudflared tunnel --url http://localhost:3001   # copy the https URL into PUBLIC_URL in .env
npm start                     # http://localhost:3001
```

**Connect a store** (admin key required):
```bash
curl -X POST http://localhost:3001/api/stores/connect \
  -H "Authorization: Bearer <admin key>" -H "Content-Type: application/json" \
  -d '{"shopDomain":"your-store.myshopify.com","clientId":"…","clientSecret":"…"}'
```
or reuse the Part 2 credentials without copying them: `node --env-file=.env --env-file=../backend/.env scripts/connect-store.js`.

On connect the service exchanges the credentials for a token (this proves they work), reads the shop name and granted scopes, **creates webhook subscriptions for every topic those scopes allow** (pointing at `PUBLIC_URL/api/webhooks/shopify`), and stores the credentials **AES-256-GCM encrypted**. Connecting again (e.g. with a new tunnel URL) replaces stale subscriptions. Add more stores the same way.

**Dashboard:** open http://localhost:3001 and sign in with a key from `DASHBOARD_USERS` in `.env`:
```
DASHBOARD_USERS=admin:<key>:*;viewer:<key>:store-a.myshopify.com|store-b.myshopify.com
```
`*` = all stores (admin). Otherwise the user only sees and exports the listed stores.

### Environment
| Variable | Purpose |
|---|---|
| `PUBLIC_URL` | https URL Shopify can reach (tunnel in development) |
| `MASTER_KEY` | 32-byte base64 key that encrypts stored store credentials |
| `DEPLOY_WEBHOOK_SECRET` | shared secret for signed CI/CD deployment events |
| `DASHBOARD_USERS` | API keys and their store scopes |
| `DEPLOY_WINDOW` | approved deploy window in IST, e.g. `1-5 10:00-19:00` (Mon–Fri) |
| `RETENTION_DAYS` | activities older than this are purged daily (default 365) |
| `SHOPIFY_API_VERSION` | default `2026-10` |

### Required scopes and webhook topics
| Scope | Topics subscribed | Category |
|---|---|---|
| `read_products` | `PRODUCTS_CREATE/UPDATE/DELETE`, `COLLECTIONS_CREATE/UPDATE/DELETE` | Products, Collections |
| `read_themes` *(optional)* | `THEMES_CREATE/UPDATE/PUBLISH/DELETE` | Themes and code |
| `read_discounts` *(optional)* | `DISCOUNTS_CREATE/UPDATE/DELETE` | Discounts |

`read_products` also gives access to the **Events API** for product and collection subjects, which is used for actor attribution.

---

## 3. API

All `/api/*` routes except webhooks need `Authorization: Bearer <key>` (or `X-API-Key`). Results are always limited to the caller's stores. Another tenant's activity ID returns 404.

| Endpoint | Purpose |
|---|---|
| `POST /api/stores/connect` | *(admin)* register or reconnect a store `{ shopDomain, clientId, clientSecret, storeName? }` |
| `GET /api/stores` | connected stores visible to the caller (credentials are never returned) |
| `POST /api/stores/:id/disconnect` | *(admin)* remove subscriptions, wipe credentials, keep history |
| `POST /api/webhooks/shopify` | Shopify deliveries, all topics and all stores (HMAC per store) |
| `POST /api/webhooks/deploy` | CI/CD deployment events (`X-Signature-256: sha256=<hex HMAC>`) |
| `GET /api/activities` | list. Filters: `storeId, category, action, actorType, from, to` (ISO, with offset), `q` (resource name, ID or description), `page, pageSize` |
| `GET /api/activities/:id` | detail: diff, actor source, raw payload, ingestion delay, duplicate count |
| `GET /api/activities/summary` | totals, last 24h, by category, store and actor type, unknown-actor count, average delay, dead letters |
| `GET /api/activities/export` | CSV of the current filter (IST and UTC columns, CSV-injection safe) |
| `GET /api/activities/stream` | Server-Sent Events: pushes new activity IDs (live dashboard) |
| `GET /api/deliveries?status=dead` | *(admin)* delivery log and dead-letter queue |
| `POST /api/deliveries/:id/retry` | *(admin)* requeue a dead delivery |

Deployment event body (see `scripts/simulate-deploy.js` and `docs/sample-payloads/ci-deployment.json`):
```json
{ "deployment_id": "…", "store_domain": "store.myshopify.com", "status": "success", "environment": "production",
  "repository": "org/theme", "branch": "main", "commit": { "sha": "…", "message": "…", "author": "github-handle" },
  "theme": { "id": 123, "name": "Dawn" }, "pipeline": { "name": "GitHub Actions", "run_id": 1 },
  "files_changed": ["sections/x.liquid"], "deployed_at": "2026-11-28T14:00:00Z" }
```

---

## 4. How to test

1. Start the service, connect the store, and open the dashboard.
2. In Shopify admin, **create, edit and delete a product**, and **create and rename a collection**. Each appears within about 5 seconds (live, without reloading).
3. Click a row to see the actor and *how it was determined*, the event vs received time, and the before/after table.
4. `npm run deploy:simulate -- your-store.myshopify.com` adds a signed CI/CD deployment (flagged if outside `DEPLOY_WINDOW`).
5. Filters: store, category, action, actor type, IST date range, search. Then **Export CSV**.
6. Tenant check: sign in with the `viewer` key. It only sees its listed stores, and `/api/activities/<other store's id>` returns 404.
7. Retries and dead-letter: stop the network or revoke a scope. Deliveries go `pending` → retried → `dead`, are visible at `/api/deliveries?status=dead`, and can be requeued.

---

## 5. Limitations (verified, not assumed)
- **Ordinary edits have no actor.** Shopify's Events API records create, delete, publish and status changes, not title, price, tag or rename edits. These show *Unknown / not supplied by event source*, and the store owner is never assumed. Proposed: instrumentation for changes made by our own tools, and the Plus audit export where available.
- **The Events API `subject_id:` filter is ignored**, so the resolver filters by time window and matches `subjectId` in code.
- **Before values need a prior snapshot.** The first update seen for a resource shows `no_prior_snapshot`. Proposed: a baseline bulk sync at connect time and nightly reconciliation (this also catches missed webhooks).
- **No webhook topics exist** for pages, blogs, articles, menus or staff in this API version. Those categories need polling, snapshot diffs, or aren't observable at all (see the coverage matrix).
- **Theme webhooks** say *which theme* changed, not which file or setting. File-level history comes from Git and the deployment events.
- **Prototype infrastructure:** SQLite, an in-process polling worker, static API keys, OFFSET pagination. The production replacements are described in the architecture doc.

## 6. Production roadmap
1. OAuth install flow plus `app/uninstalled` handling. Credentials in KMS / Secrets Manager.
2. Managed queue (SQS / Pub/Sub) with a DLQ, consumers partitioned by store. Optionally EventBridge webhook delivery.
3. PostgreSQL with monthly partitions, keyset pagination, and row-level security per tenant.
4. Baseline snapshot sync and nightly reconciliation. Polling collectors for pages, blogs, menus and theme files.
5. Instrumentation SDK for internal tools (exact staff attribution for our own changes).
6. Alerts (Slack or email) for high-risk events: theme publish, deploy outside the window, bulk deletes, unknown actor on sensitive resources.
7. SSO and roles, audit-logged exports, archival of old partitions.
