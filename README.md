# Shopify Development: Technical Assignment

Three parts, each in its own folder with its own README:

| Part | Folder | What it is | Status |
|---|---|---|---|
| 1. Theme & frontend | [`frontend/`](frontend/README.md) | Reusable **Multipurpose listing** section (products, collections, articles, pages): Liquid, scoped CSS, vanilla-JS custom element, metafields | Working, `shopify theme check` clean |
| 2. Backend & Shopify APIs | [`backend/`](backend/README.md) | Node.js + Express **product management API** on the Admin GraphQL API: list, create, update (incl. inventory), and an HMAC-verified, idempotent `products/update` webhook | Working against a dev store, Postman collection included |
| 3. Centralized master logs | [`audit/`](audit/README.md) | Multi-store **audit log prototype**: webhook + CI/CD ingestion, queue with retries and dead-letter, before/after diffs, actor attribution via the Events API, IST dashboard | Working prototype, plus the [architecture walkthrough](audit/docs/ARCHITECTURE.md) |

## Platform and versions
- **Shopify Admin GraphQL API `2026-10`** (both services). Version-specific findings are documented in [backend/README.md §5](backend/README.md#5-api-version-notes-verified-against-2026-10-by-introspection-and-live-calls) and [audit/docs/ARCHITECTURE.md §4](audit/docs/ARCHITECTURE.md#4-actor-attribution-what-is-and-isnt-knowable).
- Node.js ≥ 22.5 (tested on 26.13). Uses built-in `fetch`, `node:sqlite` and `--env-file`. The only runtime dependencies are `express` and `zod`.
- Theme: developed and previewed in **Dawn** with Shopify CLI 5.1.
- Authentication: a Dev Dashboard app installed on the development store, using the **client credentials grant** (tokens cached and refreshed automatically).

## Scopes
| Scope | Used by |
|---|---|
| `read_products`, `write_products` | Part 2 product CRUD. Part 3 product and collection webhooks and the Events API |
| `read_inventory`, `write_inventory` | Part 2 inventory activation and quantities |
| `read_locations` | Part 2 location resolution |
| `read_themes`, `read_discounts` *(optional)* | Part 3 theme and discount webhooks |

## Quick start
```bash
# Part 1: copy frontend/{sections,snippets,assets} into a Dawn checkout, then:
shopify theme dev --store your-store.myshopify.com

# Part 2
cd backend && npm install && cp .env.example .env   # fill in the store and app credentials
npm run check && npm start                          # http://localhost:3000

# Part 3
cd audit && npm install && npm run setup            # generates .env with secrets
npm start                                           # http://localhost:3001 (dashboard)
```

## Secrets
No credentials are committed. Each service ships an `.env.example` with placeholders only. `.env` files and SQLite databases are git-ignored. Loggers redact token- and secret-like fields. Stored store credentials in Part 3 are AES-256-GCM encrypted.

## Repository layout
```
frontend/   sections/ snippets/ assets/                      Part 1
backend/    src/ scripts/ postman/                            Part 2
audit/      src/ public/ scripts/ docs/ (architecture, samples) Part 3
```

## Submission material
| Item | Where |
|---|---|
| Part 1 screenshots (all four content types, mobile, metafields) | [frontend/README.md → Screenshots](frontend/README.md#screenshots), [docs/screenshots/](docs/screenshots/) |
| Part 1 saved template JSON (4 section instances) | [frontend/examples/index.json](frontend/examples/index.json) |
| Part 2 API docs + Postman collection | [backend/README.md](backend/README.md), [backend/postman/](backend/postman/) |
| Part 3 demo video (Shopify edits) + captured activity log | [docs/demo/part3-master-logs-demo.mp4](docs/demo/part3-master-logs-demo.mp4), [docs/demo/part3-captured-activity.md](docs/demo/part3-captured-activity.md), [CSV export](docs/demo/part3-activity-export.csv) |
| Part 3 architecture diagram + walkthrough answers | [audit/docs/ARCHITECTURE.md](audit/docs/ARCHITECTURE.md) |
| Part 3 sample payloads (redacted) | [audit/docs/sample-payloads/](audit/docs/sample-payloads/) |
