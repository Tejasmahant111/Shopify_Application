// Reads settings from environment variables (loaded from .env by `node --env-file`).
// Fails fast at startup if something required is missing, instead of failing
// later on the first request.

const env = process.env;

/** Returns the value, or null if it is empty or still the .env.example placeholder. */
function optional(name) {
  const value = env[name]?.trim();
  return value && !value.startsWith('your-') ? value : null;
}

function required(name) {
  const value = optional(name);
  if (!value) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return value;
}

const staticToken = optional('SHOPIFY_ADMIN_ACCESS_TOKEN');

export const config = Object.freeze({
  port: Number(env.PORT) || 3000,
  logLevel: env.LOG_LEVEL || 'info',

  shop: required('SHOPIFY_STORE_DOMAIN'),
  apiVersion: env.SHOPIFY_API_VERSION?.trim() || '2026-10',

  // Either a static token (legacy custom app) or client credentials (Dev Dashboard app).
  staticToken,
  clientId: staticToken ? env.SHOPIFY_CLIENT_ID : required('SHOPIFY_CLIENT_ID'),
  clientSecret: staticToken ? env.SHOPIFY_CLIENT_SECRET : required('SHOPIFY_CLIENT_SECRET'),

  // Dev Dashboard apps sign webhooks with the app's client secret.
  // (A placeholder value must not count as set: that bug made real webhooks fail HMAC.)
  webhookSecret: optional('SHOPIFY_WEBHOOK_SECRET') ?? optional('SHOPIFY_CLIENT_SECRET'),

  locationId: optional('SHOPIFY_LOCATION_ID'),
});
