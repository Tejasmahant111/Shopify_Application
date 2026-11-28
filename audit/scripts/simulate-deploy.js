// Simulates a CI/CD pipeline (e.g. GitHub Actions after `shopify theme push`)
// sending a signed deployment event.
// Usage: npm run deploy:simulate -- <store-domain> [success|failure]
import { createHmac, randomUUID } from 'node:crypto';

const storeDomain = process.argv[2];
if (!storeDomain) {
  console.error('Usage: npm run deploy:simulate -- your-store.myshopify.com [success|failure]');
  process.exit(1);
}
const body = JSON.stringify({
  deployment_id: randomUUID(),
  store_domain: storeDomain,
  environment: 'production',
  status: process.argv[3] || 'success',
  repository: 'acme/storefront-theme',
  branch: 'main',
  commit: {
    sha: randomUUID().replace(/-/g, '') + 'abcdef01',
    message: 'Add multipurpose listing section',
    author: 'dev-github-handle',
  },
  previous_commit: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
  theme: { id: 194222915872, name: 'Dawn (production)' },
  pipeline: { name: 'GitHub Actions: deploy-theme', run_id: Date.now() },
  files_changed: ['sections/multipurpose-listing.liquid', 'snippets/mpl-card-product.liquid', 'assets/multipurpose-listing.js'],
  deployed_at: new Date().toISOString(),
});
const signature = 'sha256=' + createHmac('sha256', process.env.DEPLOY_WEBHOOK_SECRET).update(body).digest('hex');
const res = await fetch(`http://localhost:${process.env.PORT || 3001}/api/webhooks/deploy`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature-256': signature },
  body,
});
console.log(res.status, await res.text());
