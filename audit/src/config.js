// Environment configuration. Fails fast when a required value is missing.

const env = process.env;

function optional(name) {
  const value = env[name]?.trim();
  return value && !value.startsWith('your-') && !value.startsWith('replace-') ? value : null;
}
function required(name) {
  const value = optional(name);
  if (!value) throw new Error(`Missing required environment variable ${name} (run "npm run setup" or see .env.example)`);
  return value;
}

export const config = Object.freeze({
  port: Number(env.PORT) || 3001,
  publicUrl: optional('PUBLIC_URL'), // https URL Shopify can reach; used when registering webhooks
  apiVersion: optional('SHOPIFY_API_VERSION') ?? '2026-10',

  masterKey: required('MASTER_KEY'), // base64, 32 bytes: encrypts stored store credentials
  deployWebhookSecret: required('DEPLOY_WEBHOOK_SECRET'), // shared with the CI/CD pipeline
  dashboardUsers: required('DASHBOARD_USERS'), // name:key:scope[|scope];...

  // Approved deployment window for theme/code changes, in IST. Format: "1-5 10:00-19:00" (Mon-Fri).
  deployWindow: optional('DEPLOY_WINDOW') ?? '1-5 10:00-19:00',
  // Wait before attributing an event so Shopify's Events API has caught up.
  actorLookupDelayMs: Number(env.ACTOR_LOOKUP_DELAY_MS) || 4000,
  retentionDays: Number(env.RETENTION_DAYS) || 365,
});
