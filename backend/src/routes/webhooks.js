import express, { Router } from 'express';
import { z } from 'zod';
import { verifyShopifyWebhook } from '../middleware/verifyShopifyWebhook.js';
import { recordProductUpdate, listWebhookEvents, listProductSyncState } from '../db/webhookEventsRepo.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

export const webhooksRouter = Router();

// Only the fields we use are required; everything else in the payload is kept as-is.
const productPayload = z
  .object({
    id: z.number().int().positive(),
    admin_graphql_api_id: z.string().startsWith('gid://shopify/Product/'),
    title: z.string(),
    updated_at: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be a date'),
    status: z.string().optional(),
    vendor: z.string().optional(),
    variants: z.array(z.object({ id: z.number() }).passthrough()).optional(),
  })
  .passthrough();

const reply = (res, status, body) => res.status(status).json(body);

// ---- POST /api/webhooks/products-update ---------------------------------------
// Order matters: raw body → HMAC check → headers → JSON → schema → idempotent insert.
webhooksRouter.post(
  '/products-update',
  express.raw({ type: '*/*', limit: '1mb' }),
  verifyShopifyWebhook,
  (req, res) => {
    const topic = req.get('X-Shopify-Topic');
    const shopDomain = req.get('X-Shopify-Shop-Domain');
    // Event-Id is the same for every retry of one event; fall back to Webhook-Id.
    const eventId = req.get('X-Shopify-Event-Id') || req.get('X-Shopify-Webhook-Id');

    if (topic !== 'products/update') {
      return reply(res, 400, { error: { code: 'BAD_REQUEST', message: `Unexpected topic "${topic}"` } });
    }
    if (shopDomain !== config.shop) {
      return reply(res, 403, { error: { code: 'FORBIDDEN', message: 'Webhook is for a different shop' } });
    }
    if (!eventId) {
      return reply(res, 400, { error: { code: 'BAD_REQUEST', message: 'Missing X-Shopify-Event-Id header' } });
    }

    let json;
    try {
      json = JSON.parse(req.body.toString('utf8'));
    } catch {
      return reply(res, 400, { error: { code: 'BAD_REQUEST', message: 'Body is not valid JSON' } });
    }
    const parsed = productPayload.safeParse(json);
    if (!parsed.success) {
      return reply(res, 400, {
        error: {
          code: 'BAD_REQUEST',
          message: 'Unexpected products/update payload',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    const product = parsed.data;

    const result = recordProductUpdate({
      eventId,
      webhookId: req.get('X-Shopify-Webhook-Id') ?? null,
      topic,
      shopDomain,
      apiVersion: req.get('X-Shopify-API-Version') ?? null,
      triggeredAt: req.get('X-Shopify-Triggered-At') ?? null,
      resourceId: product.admin_graphql_api_id,
      resourceTitle: product.title,
      // Payload timestamps carry the shop's UTC offset; normalise so comparisons work.
      resourceUpdatedAt: new Date(product.updated_at).toISOString(),
      status: product.status ?? null,
      vendor: product.vendor ?? null,
      variantsCount: product.variants?.length ?? null,
      payload: JSON.stringify(product),
    });

    logger.info(result.duplicate ? 'Duplicate webhook ignored' : 'Webhook recorded', {
      topic,
      eventId,
      productId: product.admin_graphql_api_id,
      deliveryCount: result.deliveryCount,
      stateUpdated: result.stateUpdated,
    });

    // Always 200 for a valid delivery (including duplicates) so Shopify stops retrying.
    reply(res, 200, { received: true, duplicate: result.duplicate, stateUpdated: result.stateUpdated });
  }
);

// ---- GET /api/webhooks/events (demo/inspection) --------------------------------
webhooksRouter.get('/events', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  res.json({ events: listWebhookEvents(limit), productState: listProductSyncState(limit) });
});
