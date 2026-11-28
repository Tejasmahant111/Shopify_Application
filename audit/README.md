# Part 3: Master Logs (Shopify activity / audit log)

A working prototype that collects changes from **multiple Shopify stores** and shows them in one dashboard: **which store, what changed, who did it, when (IST), and before/after values** where possible.

**Demo video:** [docs/demo/part3-master-logs-demo.mp4](../docs/demo/part3-master-logs-demo.mp4): a product price edited in Shopify admin appears live in the dashboard with before/after values.

The architecture diagram and the walkthrough answers are in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**. Real example events are in **[docs/sample-payloads/](docs/sample-payloads/)**.

## What's implemented
| Category | Events | Source |
|---|---|---|
| Products | create, update (incl. price, variant, stock), delete | Shopify webhooks |
| Collections | create, update, delete | Shopify webhooks |
| Themes and code | deployments from a CI/CD pipeline (simulated) | signed deploy webhook |
| Themes, discounts | create, update, delete, publish | Shopify webhooks (needs `read_themes` / `read_discounts`) |

## How it works
```
Shopify stores ──webhook──► /api/webhooks/shopify ─┐  1. check HMAC with that store's secret
CI/CD pipeline ──signed───► /api/webhooks/deploy  ─┘  2. save once (duplicates ignored) → reply 200
                                    │
                                    ▼  worker (background, with retries)
             classify → compare with last snapshot (before/after) → find actor (Events API)
                                    │
                                    ▼
                   activities table → dashboard (filters, IST times, details, CSV, live updates)
```

- **Multiple stores:** each store is connected separately, and its credentials are stored **encrypted**. Webhooks are verified with that store's own secret.
- **Queue and retries:** events are saved first and processed in the background. Failures are retried (2s, 4s, 8s…). After 5 failures they're marked **dead** (dead-letter) and can be retried by an admin.
- **Before/after values:** the last known state of each resource is saved. On the next update we compare and show which fields changed.
- **Actor (who did it):** webhooks don't include it, so we look it up in Shopify's **Events API**. If it isn't there, the dashboard shows **"Unknown / not supplied by event source"** and doesn't guess.
- **Time:** stored in UTC and shown in **IST**. Event time and received time are kept separately, so delays are visible.
- **Access:** each dashboard key only sees its allowed stores.

## Setup
Requires a dev store and a Dev Dashboard app with `read_products` (the Part 2 app works).
```bash
cd audit
npm install
npm run setup                                   # creates .env with generated secrets and dashboard keys
cloudflared tunnel --url http://localhost:3001  # put the https URL in PUBLIC_URL in .env
npm start                                       # dashboard: http://localhost:3001
node --env-file=.env --env-file=../backend/.env scripts/connect-store.js   # connect the store
```
Connecting a store checks the credentials, creates the webhook subscriptions automatically, and saves the store.
**Dashboard login:** use the key after `admin:` in `DASHBOARD_USERS` in `.env`.

| Scope | Webhook topics |
|---|---|
| `read_products` | products and collections: create / update / delete |
| `read_themes` (optional) | themes: create / update / publish / delete |
| `read_discounts` (optional) | discounts: create / update / delete |

## API
| Endpoint | Purpose |
|---|---|
| `POST /api/stores/connect` | connect a store (admin) |
| `GET /api/stores` | list stores |
| `POST /api/stores/:id/disconnect` | disconnect a store (admin) |
| `POST /api/webhooks/shopify` | receives Shopify webhooks |
| `POST /api/webhooks/deploy` | receives CI/CD deployment events |
| `GET /api/activities` | list with filters: store, category, action, actor type, date range, search, page |
| `GET /api/activities/:id` | details with before/after values |
| `GET /api/activities/summary` | dashboard numbers |
| `GET /api/activities/export` | CSV download |
| `GET /api/deliveries?status=dead` | failed events (admin) |

## How to test
1. Start the service, connect the store, and open the dashboard.
2. In Shopify admin, create, edit and delete a product, and create and rename a collection. Rows appear within about 5 seconds.
3. Click a row to see the actor, the times and the before/after table.
4. `npm run deploy:simulate -- your-store.myshopify.com` adds a deployment event.
5. Try the filters and **Export CSV**.

## Limitations (found while testing)
- **Who made an edit is often unknown.** Shopify's Events API records create, delete, publish and status changes, but **not ordinary edits** (title, price, tags). These show "Unknown" with the reason.
- **Before values** need a previous snapshot. The first update seen for a resource has no "before".
- **Pages, blogs, menus, staff** have no webhooks in this API version. They would need polling, or aren't visible to apps at all.
- **Theme webhooks** say which theme changed, not which file. File changes come from Git/CI events.
- **Prototype setup:** SQLite, an in-process worker, simple API keys. Production would use PostgreSQL, a managed queue (SQS / Pub/Sub) and SSO (see the architecture doc).
