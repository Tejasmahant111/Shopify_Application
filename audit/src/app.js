import express from 'express';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { webhooksRouter } from './routes/webhooks.js';
import { storesRouter } from './routes/stores.js';
import { activitiesRouter, deliveriesRouter } from './routes/activities.js';
import { requireUser } from './middleware/auth.js';
import { logger } from './utils/logger.js';

const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // Public, signature-verified ingestion (raw body: mounted before express.json()).
  app.use('/api/webhooks', webhooksRouter);

  app.use(express.json({ limit: '100kb' }));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));

  // Everything else needs an API key; data is filtered to the user's stores.
  app.use('/api/stores', requireUser, storesRouter);
  app.use('/api/activities', requireUser, activitiesRouter);
  app.use('/api/deliveries', requireUser, deliveriesRouter);

  // Dashboard (static). Security headers: no framing, no sniffing, strict CSP.
  app.use((req, res, next) => {
    res.set({
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:",
    });
    next();
  });
  app.use(express.static(publicDir));

  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof ZodError) {
      return res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid request',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON' } });
    logger.error('Unhandled error', { message: err.message, path: req.path });
    res.status(502).json({ error: { code: 'UPSTREAM_OR_INTERNAL_ERROR', message: err.message } });
  });
  return app;
}
