// Store onboarding / listing / disconnect.

import { Router } from 'express';
import { z } from 'zod';
import { stores } from '../db/repo.js';
import { encrypt } from '../utils/secrets.js';
import { exchangeToken, storeGraphQL, forgetToken } from '../shopify/storeClient.js';
import { TOPIC_SCOPES } from '../processing/normalizers.js';
import { requireAdmin, allowedStoreIds } from '../middleware/auth.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

export const storesRouter = Router();

const publicStore = (s) => ({
  id: s.id,
  storeName: s.store_name,
  shopDomain: s.shop_domain,
  installationStatus: s.installation_status,
  grantedScopes: s.granted_scopes?.split(',') ?? [],
  webhookTopics: JSON.parse(s.webhook_topics ?? '[]'),
  connectedAt: s.connected_at,
  disconnectedAt: s.disconnected_at,
  // credentials are never returned
});

const SUBSCRIPTIONS = /* GraphQL */ `
  query { webhookSubscriptions(first: 100) { nodes { id topic uri } } }
`;
const CREATE_SUB = /* GraphQL */ `
  mutation ($topic: WebhookSubscriptionTopic!, $uri: String!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $uri, format: JSON }) {
      webhookSubscription { id topic }
      userErrors { message }
    }
  }
`;
const DELETE_SUB = /* GraphQL */ `
  mutation ($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { message } } }
`;
const isOurEndpoint = (uri) => uri?.endsWith('/api/webhooks/shopify');

/** Makes the store's subscriptions match `topics` → our current PUBLIC_URL. */
async function syncSubscriptions(storeLike, topics, token) {
  const uri = `${config.publicUrl}/api/webhooks/shopify`;
  const { webhookSubscriptions } = await storeGraphQL(storeLike, SUBSCRIPTIONS, {}, { token });
  const ours = webhookSubscriptions.nodes.filter((s) => isOurEndpoint(s.uri));
  for (const s of ours.filter((s) => s.uri !== uri || !topics.includes(s.topic))) {
    await storeGraphQL(storeLike, DELETE_SUB, { id: s.id }, { token }); // stale tunnel URL or topic no longer wanted
  }
  const existing = new Set(ours.filter((s) => s.uri === uri).map((s) => s.topic));
  const failed = [];
  for (const topic of topics.filter((t) => !existing.has(t))) {
    const { webhookSubscriptionCreate } = await storeGraphQL(storeLike, CREATE_SUB, { topic, uri }, { token });
    if (webhookSubscriptionCreate.userErrors.length) failed.push({ topic, errors: webhookSubscriptionCreate.userErrors });
  }
  return failed;
}

storesRouter.get('/', (req, res) => {
  const ids = new Set(allowedStoreIds(req.user));
  res.json({ data: stores.all().filter((s) => ids.has(s.id)).map(publicStore) });
});

// ---- POST /api/stores/connect ---------------------------------------------------
const connectBody = z.object({
  shopDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/, 'must be a *.myshopify.com domain'),
  storeName: z.string().trim().min(1).max(120).optional(),
  clientId: z.string().min(8),
  clientSecret: z.string().min(8),
});

storesRouter.post('/connect', requireAdmin, async (req, res) => {
  const body = connectBody.parse(req.body);
  if (!config.publicUrl) {
    return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Set PUBLIC_URL so Shopify can reach the webhook endpoint' } });
  }

  // 1. Prove the credentials work for this store (and learn the granted scopes).
  const { token, scope } = await exchangeToken(body.shopDomain, body.clientId, body.clientSecret);
  const storeLike = { shop_domain: body.shopDomain };
  const { shop } = await storeGraphQL(storeLike, `query { shop { name } }`, {}, { token });
  const scopes = scope.split(',');
  const has = (s) => scopes.includes(s) || scopes.includes(s.replace('read_', 'write_'));

  // 2. Subscribe to every topic the granted scopes allow.
  const topics = Object.entries(TOPIC_SCOPES).flatMap(([s, t]) => (has(s) ? t : []));
  const failed = await syncSubscriptions(storeLike, topics, token);

  // 3. Persist with encrypted credentials.
  const store = stores.upsertConnected({
    shopDomain: body.shopDomain,
    storeName: body.storeName ?? shop.name,
    credentialsEncrypted: encrypt(JSON.stringify({ clientId: body.clientId, clientSecret: body.clientSecret })),
    grantedScopes: scope,
    webhookTopics: topics.filter((t) => !failed.some((f) => f.topic === t)),
  });
  logger.info('Store connected', { shop: body.shopDomain, topics: topics.length, failed: failed.length });
  res.status(201).json({ data: publicStore(store), failedTopics: failed });
});

// ---- POST /api/stores/:id/disconnect ---------------------------------------------
storesRouter.post('/:id/disconnect', requireAdmin, async (req, res) => {
  const store = stores.byId(Number(req.params.id));
  if (!store) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Store not found' } });
  if (store.credentials_encrypted) {
    try {
      await syncSubscriptions(store, [], undefined); // remove our subscriptions
    } catch (err) {
      logger.warn('Could not remove webhook subscriptions', { shop: store.shop_domain, reason: err.message });
    }
  }
  forgetToken(store.shop_domain);
  stores.markDisconnected(store.id); // credentials wiped; history retained per retention policy
  res.json({ data: publicStore(stores.byId(store.id)) });
});
