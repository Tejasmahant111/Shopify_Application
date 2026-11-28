# Part 2: Shopify Product Management API

A Node.js + Express API for managing products on a Shopify development store through the **Admin GraphQL API, version `2026-10`**. It also receives `products/update` webhooks, verifies them, and stores each event once.

| | |
|---|---|
| Runtime | Node.js ≥ 22.5 (tested on 26.13). Uses the built-in `fetch`, `node:sqlite` and `--env-file` |
| Dependencies | `express` 5, `zod` 3. That's all |
| Shopify API | Admin GraphQL `2026-10` (set with `SHOPIFY_API_VERSION`) |
| Auth | Dev Dashboard app with the **client credentials grant** (token cached and refreshed automatically) |
| Storage | SQLite file `data/app.db` for webhook events |

---

## 1. Architecture

```
 Client (Postman / curl)                         Shopify
        │ REST + JSON                               │ products/update webhook (HMAC signed)
        ▼                                           ▼
┌────────────────────────── Express app (src/app.js) ───────────────────────────┐
│ routes/products.js  ── zod validation ──► services/productService.js          │
│                                            services/inventoryService.js       │
│ routes/webhooks.js  ── raw body → HMAC ──► db/webhookEventsRepo.js (SQLite)   │
│ middleware/errorHandler.js  → one JSON error shape for every failure          │
└───────────────────────────────┬───────────────────────────────────────────────┘
                                ▼
          shopify/client.js   GraphQL over fetch, retries, throttle handling
          shopify/auth.js     client-credentials token, cached, refreshed on 401
          graphql/*.js        every query and mutation the app sends
                                ▼
                    Shopify Admin GraphQL API 2026-10
```

**Layers:** routes handle HTTP and validation only. Services contain the business steps. `shopify/` is the only code that talks to Shopify. `graphql/` holds the query text so it can be reviewed or pasted into GraphiQL.

```
backend/
├── src/
│   ├── server.js, app.js, config.js
│   ├── routes/          products.js, webhooks.js
│   ├── services/        productService.js, inventoryService.js
│   ├── shopify/         auth.js, client.js, userErrors.js
│   ├── graphql/         products.js, productMutations.js, inventory.js
│   ├── db/              database.js (schema), webhookEventsRepo.js
│   ├── middleware/      validate.js, errorHandler.js, verifyShopifyWebhook.js
│   └── utils/           logger.js (redacts secrets), errors.js
├── scripts/             check-connection.js, register-webhook.js, send-test-webhook.js
├── postman/             shopify-product-api.postman_collection.json
└── .env.example
```

---

## 2. Setup

### 2.1 Create the app and grant scopes
1. In the [Dev Dashboard](https://dev.shopify.com), go to **Apps → Create app**.
2. In the app version, set **Access scopes** to:

   | Scope | Why |
   |---|---|
   | `read_products`, `write_products` | list, create and update products and variants |
   | `read_inventory`, `write_inventory` | activate inventory at a location and set quantities |
   | `read_locations` | resolve the primary location and validate `locationId` |

   No other scopes are requested (least privilege). The `products/update` webhook topic only needs `read_products`.
3. Release the version and **install** the app on the development store.
4. Copy the **Client ID** and **Client secret** from the app's **Settings** page.

### 2.2 Configure and run
```bash
cd backend
npm install
cp .env.example .env        # then fill in the values below
npm run check               # proves auth works: prints shop, granted scopes, locations
npm start                   # http://localhost:3000
```

| Variable | Required | Notes |
|---|---|---|
| `SHOPIFY_STORE_DOMAIN` | ✅ | `your-store.myshopify.com` |
| `SHOPIFY_API_VERSION` | | defaults to `2026-10` |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | ✅ | exchanged for an access token (expires after about 24h, refreshed automatically) |
| `SHOPIFY_ADMIN_ACCESS_TOKEN` | | optional static `shpat_` token from a legacy custom app. Used instead of the above if set |
| `SHOPIFY_WEBHOOK_SECRET` | | defaults to the client secret, which is what Dev Dashboard apps sign webhooks with |
| `SHOPIFY_LOCATION_ID` | | default stock location. Otherwise the shop's primary location is used |
| `PORT`, `LOG_LEVEL`, `DATABASE_PATH` | | `3000`, `info`, `data/app.db` |

`.env` is git-ignored. Values still set to the `your-…` placeholders are treated as unset.

### 2.3 Receiving real webhooks locally
Shopify must reach the server over HTTPS, so expose it with a tunnel and register the subscription:
```bash
cloudflared tunnel --url http://localhost:3000            # prints https://<random>.trycloudflare.com
npm run webhook:register -- https://<random>.trycloudflare.com
```
`register-webhook.js` calls `webhookSubscriptionCreate(topic: PRODUCTS_UPDATE)` and removes subscriptions that point at an old tunnel URL. In production the subscription would be declared in `shopify.app.toml` and deployed with the Shopify CLI instead.

---

## 3. Endpoints

All responses are JSON. Errors always have this shape:
```json
{ "error": { "code": "BAD_REQUEST", "message": "Request validation failed", "details": [ { "path": "variants.0.price", "message": "must be a decimal amount like \"19.99\"" } ] } }
```

| Status | When |
|---|---|
| 400 | invalid query, body or headers (zod), malformed JSON, unknown fields on update |
| 401 | webhook HMAC invalid |
| 403 | webhook for a different shop |
| 404 | product does not exist |
| 409 | inventory compare-and-swap failed (`CHANGE_FROM_QUANTITY_STALE`) |
| 422 | Shopify `userErrors`, or a variant that doesn't belong to the product |
| 502 / 503 | Shopify error, or Shopify unreachable after retries |

### `GET /api/products`
Cursor-paginated list.

| Query | Default | Notes |
|---|---|---|
| `limit` | 10 | 1–25 (keeps the query under Shopify's 1000-point cost limit with 20 variants per product) |
| `after` / `before` | | cursor from `pageInfo.nextCursor` / `previousCursor` (not both) |
| `status` | | `active`, `draft`, `archived`, `unlisted` (case-insensitive) |
| `vendor`, `productType`, `search` | | `search` matches the title. Values are quoted and escaped before being placed in Shopify's search syntax |
| `sort`, `order` | `id`, `asc` | `sort` = `id`, `title`, `created_at` or `updated_at` |

```json
{
  "data": [{
    "id": "gid://shopify/Product/1566…", "numericId": "1566…", "title": "…", "description": "…",
    "descriptionHtml": "…", "status": "ACTIVE", "vendor": "…", "productType": "…", "tags": [],
    "totalInventory": 16, "variantsCount": 3, "variantsTruncated": false,
    "variants": [{ "id": "gid://shopify/ProductVariant/…", "title": "M", "sku": "TEE-M", "price": "749.00",
                   "compareAtPrice": "799.00", "inventoryQuantity": 20, "inventoryItemId": "gid://shopify/InventoryItem/…",
                   "inventoryTracked": true, "options": [{ "name": "Size", "value": "M" }] }]
  }],
  "pageInfo": { "hasNextPage": true, "hasPreviousPage": false, "nextCursor": "eyJ…", "previousCursor": null }
}
```

### `GET /api/products/:id`
`:id` is the numeric ID or a `gid://shopify/Product/…` GID. Returns `{ "data": product }`.

### `POST /api/products` → `201 Created`
```json
{
  "title": "Organic Tee",
  "description": "<p>HTML allowed</p>",
  "vendor": "Tejas Goods", "productType": "T-Shirts", "tags": ["summer"],
  "status": "draft",
  "options": [{ "name": "Size", "values": ["S", "M", "L"] }],
  "variants": [
    { "options": { "Size": "S" }, "price": "799", "compareAtPrice": "999", "sku": "TEE-S", "inventoryQuantity": 5 },
    { "options": { "Size": "M" }, "price": "799", "sku": "TEE-M", "inventoryQuantity": 8 },
    { "options": { "Size": "L" }, "price": "849", "sku": "TEE-L", "inventoryQuantity": 3 }
  ],
  "locationId": "gid://shopify/Location/…"
}
```
- `title` and `variants` are required. Without `options`, exactly one variant is allowed.
- Every variant must choose a valid value for every option. Duplicate combinations are rejected. At most 3 options.
- `status` defaults to **DRAFT**, so nothing is published by accident.

### `PUT /api/products/:id`
Partial update: only the fields you send change.
```json
{
  "title": "Organic Tee (2026)", "status": "active", "tags": ["summer", "sale"],
  "variants": [
    { "id": 68632475074848, "price": "749.00", "compareAtPrice": null, "inventoryQuantity": 20, "expectedQuantity": 8 }
  ],
  "locationId": "gid://shopify/Location/…"
}
```
- `tags` replaces the whole tag list. `compareAtPrice: null` removes the compare-at price.
- `expectedQuantity` (optional) turns on compare-and-swap. The stock is only changed if it currently equals this value, otherwise you get `409`.
- Unknown fields return `400` instead of being silently ignored.

### `POST /api/webhooks/products-update`
Called by Shopify. Processing order: **raw body → HMAC → headers (topic, shop, event id) → JSON + schema → idempotent insert → 200**.
```json
{ "received": true, "duplicate": false, "stateUpdated": true }
```

### `GET /api/webhooks/events`
For inspection and demos: returns recorded events and the latest product state. (In production this would sit behind admin auth.)

### `GET /health`
Liveness check: `{ status, shop, apiVersion }`.

---

## 4. How products and inventory are written

In Shopify's model, inventory quantity is **not** a product or variant field:

```
Product ──< ProductVariant ── InventoryItem ──< InventoryLevel (per Location) → quantities: available, on_hand, …
```

**Create** (`services/productService.js → createProduct`):
1. `productCreate(product:)` creates the product and its `productOptions`. Shopify adds one placeholder variant.
2. With options: `productVariantsBulkCreate(strategy: REMOVE_STANDALONE_VARIANT)` creates the real variants with `price`, `inventoryItem { sku, tracked }` and `inventoryQuantities [{ locationId, availableQuantity }]`.
   Without options: `productVariantsBulkUpdate` sets price and SKU on the placeholder, then `inventoryActivate` and `inventorySetQuantities` set its stock.
3. If step 2 fails, the product from step 1 is **deleted** (a compensating action), so a failed request leaves no half-created product.

**Update** (`updateProduct`):
- **Pre-flight before any write:** the product exists, and every variant ID belongs to *this* product (checked with `nodes(ids:)`).
- `productUpdate` → `productVariantsBulkUpdate` (one call for all variants) → `inventorySetQuantities` at the resolved location.
- Shopify has no multi-mutation transaction. If a later step fails, the error includes `appliedSteps`.

**Location resolution:** request `locationId` (validated to exist and be active), then `SHOPIFY_LOCATION_ID`, then the shop's primary location (`location` query without an id, cached).

---

## 5. API-version notes (verified against `2026-10` by introspection and live calls)

| Finding | How the code handles it |
|---|---|
| `InventoryQuantityInput.changeFromQuantity` is **mandatory** (a value or an explicit `null`) and implements compare-and-swap | create sends `null` (the new item has no concurrent writers). Update sends the client's `expectedQuantity`. A stale value is mapped to **409** |
| `@idempotent(key:)` is **required** on inventory mutations (`inventoryActivate`, `inventorySetQuantities`). Omitting it returns *"The @idempotent directive is required"* | every call sends a fresh UUID, which stays the same across that call's retries, so a retried write applies once |
| `productCreate` / `productUpdate` take `product:` input (not the old `input:`) and `productOptions` | used as is |
| `ProductStatus` includes **`UNLISTED`** | accepted in filters and bodies |
| `WebhookSubscriptionInput` uses `uri` (not `callbackUrl`) | used in `register-webhook.js` |
| `products.query` search syntax | `status:active AND vendor:"…"`, with user values quoted and escaped |

Upgrading the version means changing `SHOPIFY_API_VERSION`, running `npm run check`, and re-checking the mutations above. Shopify supports each version for about 12 months.

---

## 6. Reliability and security

**Retries** (`shopify/client.js`), up to 5 attempts:
| Condition | Strategy |
|---|---|
| GraphQL `THROTTLED` | wait exactly until the cost bucket refills: `(requestedQueryCost − currentlyAvailable) / restoreRate` |
| HTTP 429 | honour `Retry-After` |
| HTTP 5xx, network error, 20s timeout | exponential backoff with jitter (0.5s, 1s, 2s, 4s… capped at 10s) |
| HTTP 401 | fetch a new token once, then retry |
| other 4xx, GraphQL validation errors, `userErrors` | not retried (retrying cannot succeed) |

**Webhooks**
- HMAC-SHA256 over the **raw** body (the route is mounted before `express.json()`), compared with `crypto.timingSafeEqual`.
- **Idempotent:** `webhook_events.event_id` (`X-Shopify-Event-Id`, the same on every retry) is `UNIQUE`. A duplicate increments `delivery_count`, returns 200, and does nothing else. The database enforces this, so two simultaneous deliveries cannot both insert.
- **Out-of-order safe:** `product_sync_state` is only updated when the payload's `updated_at` (normalised to UTC) is newer than the stored one.
- Event time (`triggered_at`, `updated_at`) is stored separately from `received_at`, so delays are visible.
- Every valid delivery gets a fast 200, so Shopify stops retrying.

**Secrets and data**
- Credentials only come from the environment. `config.js` fails fast at startup if a required value is missing.
- The logger redacts any field named like `token`, `secret`, `password`, `authorization`, `hmac` or `cookie`. Token responses are never logged.
- Webhook payloads for products contain no customer personal data.

---

## 7. Testing

| What | How |
|---|---|
| Connection, scopes, locations | `npm run check` |
| All endpoints | import `postman/shopify-product-api.postman_collection.json`. Set `baseUrl`, `shopDomain`, and `webhookSecret` in a **Postman environment** (keeps the secret out of the collection), then run the collection. Each request has test assertions |
| Signed webhooks without Shopify | `npm run webhook:test -- valid \| duplicate \| bad-hmac \| stale` |
| Real end-to-end webhook | tunnel + `npm run webhook:register`, edit a product in Shopify admin, then open `GET /api/webhooks/events` |

Scenarios verified against the dev store: list and pagination, filters, create (simple and with variants), validation errors, update of fields, price and stock, stale compare-and-swap (409), foreign variant (422), unknown product (404), duplicate webhook, invalid HMAC (401), out-of-order event, and a real Shopify `products/update` delivery.

---

## 8. Known limitations and next steps
- **Variants per product in responses:** the first 20, with `variantsTruncated: true` beyond that. A dedicated variants endpoint with its own pagination would remove the cap.
- **Not atomic across mutations.** Create rolls back by deleting the product. Update reports `appliedSteps`. `productSet` (one synchronous mutation) is an alternative for full-replace semantics.
- **Webhook processing is synchronous** (a fast SQLite insert). In production: acknowledge immediately, enqueue (e.g. SQS, Pub/Sub or BullMQ), process in workers with retries and a dead-letter queue, and run a periodic reconciliation job, because Shopify does not guarantee delivery of every webhook.
- **Single store** configuration. The multi-store design is part of the Part 3 audit service.
- **No API authentication** on this service itself. It is meant to run behind an internal gateway. Production would add API keys or OAuth and rate limiting.
- **Not implemented (optional bonus items):** Bulk Operations import, a read cache. A short-TTL cache for `GET /api/products`, invalidated by the `products/update` webhook, would be the natural next step.
- On Windows, `npm run dev` (`node --watch`) can restart in a loop when SQLite writes to `data/`. Use `npm start`.
