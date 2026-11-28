// Obtains the Admin API access token.
//
// Dev Dashboard apps installed on a store in the same organization can use the
// OAuth "client credentials" grant: POST client_id + client_secret to the store
// and receive an access token that expires after ~24h. We cache it in memory and
// fetch a new one shortly before it expires (or immediately after a 401).

import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { upstreamError } from '../utils/errors.js';

const REFRESH_MARGIN_MS = 5 * 60 * 1000; // renew 5 minutes before expiry

let cached = null; // { token, expiresAt }
let pending = null; // shared promise so parallel requests trigger only one fetch

export async function getAccessToken() {
  if (config.staticToken) return config.staticToken;
  if (cached && Date.now() < cached.expiresAt - REFRESH_MARGIN_MS) return cached.token;

  pending ??= requestToken().finally(() => {
    pending = null;
  });
  return pending;
}

/** Called after a 401 so the next call fetches a fresh token. */
export function invalidateAccessToken() {
  cached = null;
}

async function requestToken() {
  const url = `https://${config.shop}/admin/oauth/access_token`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    // Never include the response body verbatim: it could echo credentials.
    logger.error('Access token request failed', { status: response.status });
    throw upstreamError(`Could not obtain Shopify access token (HTTP ${response.status})`);
  }

  const body = await response.json();
  cached = {
    token: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
  };
  logger.info('Obtained Admin API access token', { grantedScopes: body.scope, expiresInSec: body.expires_in });
  return cached.token;
}
