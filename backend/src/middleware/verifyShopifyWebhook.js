// Verifies that a webhook really comes from Shopify.
//
// Shopify computes HMAC-SHA256(raw request body, app secret), base64-encodes it,
// and sends it in X-Shopify-Hmac-Sha256. We recompute it over the RAW bytes
// (req.body must be a Buffer from express.raw(), not parsed JSON) and compare in
// constant time so the comparison itself doesn't leak information via timing.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

export function isValidShopifyHmac(rawBody, hmacHeader, secret = config.webhookSecret) {
  if (!Buffer.isBuffer(rawBody) || !hmacHeader || !secret) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const received = Buffer.from(hmacHeader, 'base64');
  return received.length === expected.length && timingSafeEqual(expected, received);
}

export function verifyShopifyWebhook(req, res, next) {
  if (!isValidShopifyHmac(req.body, req.get('X-Shopify-Hmac-Sha256'))) {
    logger.warn('Rejected webhook: invalid HMAC', {
      topic: req.get('X-Shopify-Topic'),
      shopDomain: req.get('X-Shopify-Shop-Domain'),
    });
    return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid webhook signature' } });
  }
  next();
}
