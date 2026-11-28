# Part 2: Shopify Product Management API

A Node.js + Express API that manages products in a Shopify development store using the **Admin GraphQL API (version `2026-10`)**. It also receives `products/update` webhooks, verifies them, and saves each event once.

- **Node.js** 22.5+ (tested on 26). Libraries: `express`, `zod` (validation)
- **Storage:** SQLite file (`data/app.db`) for webhook events, using Node's built-in `node:sqlite`
- **Auth:** Dev Dashboard app. The server swaps the Client ID and secret for an access token (client credentials grant) and refreshes it automatically.

## Folder structure
```
src/
  server.js, app.js, config.js
  routes/      products.js, webhooks.js          HTTP endpoints + input validation
  services/    productService.js, inventoryService.js   business logic
  shopify/     auth.js, client.js, userErrors.js  token + GraphQL calls with retries
  graphql/     products.js, productMutations.js, inventory.js   all queries/mutations
  db/          database.js, webhookEventsRepo.js  SQLite tables
  middleware/  validate.js, errorHandler.js, verifyShopifyWebhook.js
  utils/       logger.js (hides secrets), errors.js
scripts/       check-connection.js, register-webhook.js, send-test-webhook.js
postman/       shopify-product-api.postman_collection.json
```

## Setup
1. In the **Dev Dashboard** (dev.shopify.com), create an app with these scopes, release it, and install it on your dev store:

   | Scope | Why |
   |---|---|
   | `read_products`, `write_products` | list, create, update products |
   | `read_inventory`, `write_inventory` | set stock quantities |
   | `read_locations` | find the location where stock is stored |

2. Configure and run:
   ```bash
   cd backend
   npm install
   cp .env.example .env     # fill in SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
   npm run check            # tests the connection (shop name, scopes, locations)
   npm start                # http://localhost:3000
   ```

3. Webhooks (Shopify needs a public URL to reach your PC):
   ```bash
   cloudflared tunnel --url http://localhost:3000
   npm run webhook:register -- https://<your-tunnel>.trycloudflare.com
   ```

## Endpoints

| Endpoint | What it does |
|---|---|
| `GET /api/products` | List products with variants and prices. `?limit=10&status=active&after=<cursor>`. Also `vendor`, `productType`, `search`, `sort`, `order` |
| `GET /api/products/:id` | One product |
| `POST /api/products` | Create a product with options, variants, prices and stock |
| `PUT /api/products/:id` | Update product fields, variant prices and stock |
| `POST /api/webhooks/products-update` | Receives Shopify's `products/update` webhook |
| `GET /api/webhooks/events` | Shows saved webhook events (for testing) |

**Create example**
```json
POST /api/products
{
  "title": "Organic Tee", "vendor": "Tejas Goods", "tags": ["summer"], "status": "draft",
  "options": [{ "name": "Size", "values": ["S", "M"] }],
  "variants": [
    { "options": { "Size": "S" }, "price": "799", "sku": "TEE-S", "inventoryQuantity": 5 },
    { "options": { "Size": "M" }, "price": "799", "sku": "TEE-M", "inventoryQuantity": 8 }
  ]
}
```

**Update example** (only the fields you send are changed)
```json
PUT /api/products/123
{
  "title": "Organic Tee (2026)", "status": "active",
  "variants": [{ "id": 456, "price": "749.00", "inventoryQuantity": 20, "expectedQuantity": 8 }]
}
```
`expectedQuantity` is optional. If it's sent, the stock is only changed when the current stock equals it; otherwise you get `409 Conflict`.

**Errors** always look like `{ "error": { "code", "message", "details" } }`:
`400` bad input · `401` bad webhook signature · `404` not found · `409` stock changed meanwhile · `422` Shopify rejected the data · `502/503` Shopify error or unreachable.

## How it works

**Products and inventory are separate in Shopify:** Product → Variant (price, SKU) → Inventory item → stock per location. So:
- **Create:** `productCreate` (product + options) → `productVariantsBulkCreate` (variants with price and stock) or `productVariantsBulkUpdate` + `inventorySetQuantities` (single variant). If a later step fails, the half-created product is deleted.
- **Update:** checks that the product exists and the variants belong to it, then `productUpdate` → `productVariantsBulkUpdate` → `inventorySetQuantities`.

**Things found in API version 2026-10:**
- `inventorySetQuantities` requires `changeFromQuantity` (a value or `null`). It's a safety check against overwriting someone else's stock change.
- Inventory mutations require an `@idempotent(key)` directive. We send a unique key so a retried request is applied only once.
- Product status can also be `UNLISTED`.

**Rate limits and errors:** if Shopify is busy (throttled or 429), we wait the right amount of time and retry. Network errors and 5xx are retried with increasing waits (0.5s, 1s, 2s…). An expired token is refreshed once. Up to 5 attempts in total.

**Webhook security:**
- **HMAC check:** the signature is calculated over the raw request body with the app secret and compared safely.
- **No duplicates:** each event has an ID (`X-Shopify-Event-Id`), and the database stores it only once. Repeats are counted but not saved again.
- **Out of order:** a product's saved state is only updated if the event is newer than what we already have.

## Testing
- `npm run check`: connection test
- **Postman:** import `postman/shopify-product-api.postman_collection.json`, set `baseUrl`, `shopDomain` and `webhookSecret` in an environment, and run it (16 requests with automatic checks)
- `npm run webhook:test -- valid | duplicate | bad-hmac | stale`: sends signed test webhooks
- Real webhook: edit a product in Shopify admin, then open `http://localhost:3000/api/webhooks/events`

## Known limitations
- Shows the first 20 variants per product (a flag says when there are more).
- Several mutations can't be one transaction in Shopify: create rolls back, and update reports which steps were applied.
- Webhook processing is synchronous (fast). A production version would use a queue.
- Single store, no API authentication on this service itself.
- On Windows use `npm start`, not `npm run dev` (watch mode restarts when the database file changes).
