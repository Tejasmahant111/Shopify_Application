// Builds the Express app (kept separate from server.js so it can be tested
// without opening a network port).

import express from 'express';
import { productsRouter } from './routes/products.js';
import { webhooksRouter } from './routes/webhooks.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { config } from './config.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // Mounted BEFORE express.json(): HMAC verification needs the raw, unparsed
  // body, so the webhook route reads it with express.raw() itself.
  app.use('/api/webhooks', webhooksRouter);

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => res.json({ status: 'ok', shop: config.shop, apiVersion: config.apiVersion }));
  app.use('/api/products', productsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
