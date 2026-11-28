// Reads settings from environment variables (loaded from .env by `node --env-file`).
// Fails fast at startup if something required is missing, instead of failing
// later on the first request.

const env = process.env;

function required(name) {
  const value = env[name]?.trim();
  if (!value || value.startsWith('your-')) {
    throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  }
  return value;
}

const staticToken = env.SHOPIFY_ADMIN_ACCESS_TOKEN?.trim() || null;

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
  webhookSecret: env.SHOPIFY_WEBHOOK_SECRET?.trim() || env.SHOPIFY_CLIENT_SECRET?.trim(),

  locationId: env.SHOPIFY_LOCATION_ID?.trim() || null,
});
