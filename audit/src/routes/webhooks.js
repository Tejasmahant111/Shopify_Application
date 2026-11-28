// Ingestion endpoints. Both do the minimum synchronously:
// raw body → signature check → identify store → dedup insert into the queue → 200.

import express, { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { stores, deliveries } from '../db/repo.js';
import { storeCredentials } from '../shopify/storeClient.js';
import { SHOPIFY_TOPICS } from '../processing/normalizers.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

export const webhooksRouter = Router();

function safeEqual(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}
const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });

// ---- POST /api/webhooks/shopify (all topics, all stores) -------------------------
// One endpoint for every topic: the store comes from X-Shopify-Shop-Domain and the
// HMAC is checked with THAT store's app secret, so a store can't forge another's events.
webhooksRouter.post('/shopify', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const shopDomain = req.get('X-Shopify-Shop-Domain');
  const topic = req.get('X-Shopify-Topic');
  const eventId = req.get('X-Shopify-Event-Id') || req.get('X-Shopify-Webhook-Id');
  const hmac = req.get('X-Shopify-Hmac-Sha256');

  const store = shopDomain && stores.byDomain(shopDomain);
  if (!store || store.installation_status !== 'active' || !store.credentials_encrypted) {
    logger.warn('Webhook for unknown or disconnected store', { shopDomain, topic });
    return fail(res, 401, 'UNAUTHORIZED', 'Unknown or disconnected store');
  }
  const { clientSecret } = storeCredentials(store);
  const expected = createHmac('sha256', clientSecret).update(req.body).digest();
  if (!hmac || !safeEqual(expected, Buffer.from(hmac, 'base64'))) {
    logger.warn('Rejected webhook: invalid HMAC', { shopDomain, topic });
    return fail(res, 401, 'UNAUTHORIZED', 'Invalid webhook signature');
  }
  if (!SHOPIFY_TOPICS[topic]) return fail(res, 400, 'BAD_REQUEST', `Unsupported topic ${topic}`);
  if (!eventId) return fail(res, 400, 'BAD_REQUEST', 'Missing X-Shopify-Event-Id');
  try {
    JSON.parse(req.body.toString('utf8'));
  } catch {
    return fail(res, 400, 'BAD_REQUEST', 'Body is not valid JSON');
  }

  const result = deliveries.enqueue({
    storeId: store.id,
    source: 'shopify_webhook',
    topic,
    eventId,
    deliveryId: req.get('X-Shopify-Webhook-Id') ?? null,
    triggeredAt: req.get('X-Shopify-Triggered-At') ?? null,
    payload: req.body.toString('utf8'),
    delayMs: config.actorLookupDelayMs,
  });
  logger.info(result.duplicate ? 'Duplicate webhook ignored' : 'Webhook queued', { shopDomain, topic, eventId });
  res.status(200).json({ received: true, duplicate: result.duplicate });
});

// ---- POST /api/webhooks/deploy (CI/CD pipeline) ----------------------------------
// Signed GitHub-style: X-Signature-256: sha256=<hex HMAC of raw body>.
const deployPayload = z.object({
  deployment_id: z.string().min(1),
  store_domain: z.string().min(1),
  environment: z.string().default('production'),
  status: z.enum(['success', 'failure', 'started']),
  repository: z.string().min(1),
  branch: z.string().min(1),
  commit: z.object({ sha: z.string().min(7), message: z.string(), author: z.string() }),
  previous_commit: z.string().optional(),
  theme: z.object({ id: z.union([z.string(), z.number()]).optional(), name: z.string() }),
  pipeline: z.object({ name: z.string(), run_id: z.union([z.string(), z.number()]).optional() }),
  files_changed: z.array(z.string()).max(500).optional(),
  deployed_at: z.string().refine((s) => !Number.isNaN(Date.parse(s))),
});

webhooksRouter.post('/deploy', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  const signature = req.get('X-Signature-256') ?? '';
  const expected = 'sha256=' + createHmac('sha256', config.deployWebhookSecret).update(req.body).digest('hex');
  if (!safeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return fail(res, 401, 'UNAUTHORIZED', 'Invalid deployment signature');
  }
  let parsed;
  try {
    parsed = deployPayload.safeParse(JSON.parse(req.body.toString('utf8')));
  } catch {
    return fail(res, 400, 'BAD_REQUEST', 'Body is not valid JSON');
  }
  if (!parsed.success) return fail(res, 400, 'BAD_REQUEST', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));

  const store = stores.byDomain(parsed.data.store_domain);
  if (!store) return fail(res, 404, 'NOT_FOUND', 'store_domain is not a connected store');

  const result = deliveries.enqueue({
    storeId: store.id,
    source: 'ci_cd',
    topic: 'deployment',
    eventId: parsed.data.deployment_id,
    deliveryId: null,
    triggeredAt: parsed.data.deployed_at,
    payload: JSON.stringify(parsed.data),
  });
  res.status(200).json({ received: true, duplicate: result.duplicate });
});
