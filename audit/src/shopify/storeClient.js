// Per-store Admin API access. Each store has its own (encrypted) credentials and
// its own cached token, so one slow or failing store never affects another.

import { config } from '../config.js';
import { decrypt } from '../utils/secrets.js';
import { logger } from '../utils/logger.js';

const tokens = new Map(); // shop_domain -> { token, expiresAt }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** OAuth client credentials grant (Dev Dashboard apps installed in the same organisation). */
export async function exchangeToken(shopDomain, clientId, clientSecret) {
  const res = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Token request for ${shopDomain} failed with HTTP ${res.status}`);
  const body = await res.json();
  return { token: body.access_token, scope: body.scope, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
}

export const storeCredentials = (store) => JSON.parse(decrypt(store.credentials_encrypted));

async function tokenFor(store) {
  const cached = tokens.get(store.shop_domain);
  if (cached && Date.now() < cached.expiresAt - 300_000) return cached.token;
  const { clientId, clientSecret } = storeCredentials(store);
  const fresh = await exchangeToken(store.shop_domain, clientId, clientSecret);
  tokens.set(store.shop_domain, fresh);
  return fresh.token;
}

export const forgetToken = (shopDomain) => tokens.delete(shopDomain);

/** GraphQL call with retry on throttling, 429, 5xx and network errors (3 attempts). */
export async function storeGraphQL(store, query, variables = {}, { token } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`https://${store.shop_domain}/admin/api/${config.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token ?? (await tokenFor(store)) },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 401) forgetToken(store.shop_domain);
      if (res.status === 429 || res.status >= 500 || res.status === 401) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { permanent: true });
      const body = await res.json();
      if (body.errors?.some((e) => e.extensions?.code === 'THROTTLED')) throw new Error('THROTTLED');
      if (body.errors?.length) {
        throw Object.assign(new Error(body.errors.map((e) => e.message).join('; ')), { permanent: true });
      }
      return body.data;
    } catch (err) {
      if (err.permanent || attempt >= 3) throw err;
      const wait = 500 * 2 ** attempt + Math.random() * 250;
      logger.warn('Shopify call failed, retrying', { shop: store.shop_domain, attempt, waitMs: Math.round(wait), reason: err.message });
      await sleep(wait);
    }
  }
}
