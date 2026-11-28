import { createApp } from './app.js';
import { startWorker } from './processing/worker.js';
import { activities } from './db/repo.js';
import { config } from './config.js';
import { logger } from './utils/logger.js';

const server = createApp().listen(config.port, () =>
  logger.info('Master Logs listening', { url: `http://localhost:${config.port}`, publicUrl: config.publicUrl })
);
const stopWorker = startWorker();

// Retention: delete activities older than RETENTION_DAYS once a day.
const purge = () => {
  const cutoff = new Date(Date.now() - config.retentionDays * 864e5).toISOString();
  const { changes } = activities.purgeOlderThan(cutoff);
  if (changes) logger.info('Retention purge', { deleted: changes, cutoff });
};
purge();
setInterval(purge, 864e5).unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopWorker();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
