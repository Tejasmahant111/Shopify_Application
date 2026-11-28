// Creates .env with freshly generated secrets (never overwrites an existing .env).
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

if (existsSync('.env')) {
  console.log('.env already exists, leaving it unchanged.');
  process.exit(0);
}
const key = () => randomBytes(24).toString('base64url');
const lines = [
  'PORT=3001',
  '# Public https URL that forwards to this server (e.g. a cloudflared tunnel)',
  'PUBLIC_URL=',
  'SHOPIFY_API_VERSION=2026-10',
  `MASTER_KEY=${randomBytes(32).toString('base64')}`,
  `DEPLOY_WEBHOOK_SECRET=${key()}`,
  '# name:key:scope|scope;...   scope "*" = all stores (admin), or a shop domain',
  `DASHBOARD_USERS=admin:${key()}:*;viewer:${key()}:example.myshopify.com`,
  'DEPLOY_WINDOW=1-5 10:00-19:00',
  'RETENTION_DAYS=365',
];
writeFileSync('.env', lines.join('\n') + '\n');
console.log('Created .env with generated secrets. Your admin dashboard key is the value after "admin:" in DASHBOARD_USERS.');
