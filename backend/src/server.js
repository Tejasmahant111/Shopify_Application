import { createApp } from './app.js';
import { config } from './config.js';
import { logger } from './utils/logger.js';

const server = createApp().listen(config.port, () => {
  logger.info('Server listening', { url: `http://localhost:${config.port}`, shop: config.shop, apiVersion: config.apiVersion });
});

// Graceful shutdown: stop accepting connections, let in-flight requests finish.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logger.info('Shutting down', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
