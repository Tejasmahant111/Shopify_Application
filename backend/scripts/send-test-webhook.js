// Sends a correctly signed products/update webhook to the local server, the same
// way Shopify would, so the endpoint can be tested without a public URL.
//
// Usage: npm run webhook:test -- [scenario]
//   valid      (default) new event
//   duplicate  same event sent twice (second must be ignored)
//   bad-hmac   wrong signature (must be rejected with 401)
//   stale      older updated_at arriving late (event stored, product state untouched)

import { createHmac, randomUUID } from 'node:crypto';
import { config } from '../src/config.js';

const url = process.env.WEBHOOK_URL || `http://localhost:${config.port}/api/webhooks/products-update`;
const scenario = process.argv[2] || 'valid';

const payload = (updatedAt) => ({
  id: 1000000001,
  admin_graphql_api_id: 'gid://shopify/Product/1000000001',
  title: 'Signed Test Product',
  status: 'active',
  vendor: 'Test Vendor',
  updated_at: updatedAt,
  variants: [{ id: 2000000001, price: '10.00' }],
});

async function send(body, { eventId = randomUUID(), secret = config.webhookSecret } = {}) {
  const raw = JSON.stringify(body);
  const hmac = createHmac('sha256', secret).update(raw).digest('base64');
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': 'products/update',
      'X-Shopify-Shop-Domain': config.shop,
      'X-Shopify-Hmac-Sha256': hmac,
      'X-Shopify-Event-Id': eventId,
      'X-Shopify-Webhook-Id': randomUUID(),
      'X-Shopify-API-Version': config.apiVersion,
      'X-Shopify-Triggered-At': new Date().toISOString(),
    },
    body: raw,
  });
  console.log(`  → HTTP ${res.status}`, await res.text());
}

const now = new Date().toISOString();
switch (scenario) {
  case 'duplicate': {
    const eventId = randomUUID();
    console.log('First delivery:');
    await send(payload(now), { eventId });
    console.log('Retry of the SAME event:');
    await send(payload(now), { eventId });
    break;
  }
  case 'bad-hmac':
    console.log('Signed with the wrong secret:');
    await send(payload(now), { secret: 'not-the-real-secret' });
    break;
  case 'stale':
    console.log('Late event with an OLDER updated_at:');
    await send(payload('2020-01-01T00:00:00Z'));
    break;
  default:
    console.log('New event:');
    await send(payload(now));
}
