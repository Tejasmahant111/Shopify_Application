// GraphQL client for the Shopify Admin API with retry/backoff.
//
// What gets retried (up to MAX_ATTEMPTS):
//   - THROTTLED GraphQL errors  -> wait exactly as long as the cost bucket needs to refill
//   - HTTP 429 Too Many Requests -> honour the Retry-After header
//   - HTTP 5xx and network errors/timeouts -> exponential backoff with jitter
//   - HTTP 401 -> refresh the access token once, then retry
// What is NOT retried: other 4xx and non-throttle GraphQL errors (retrying won't help).
//
// Shopify's GraphQL rate limit is a "leaky bucket" of cost points. Each response
// reports `extensions.cost.throttleStatus` { currentlyAvailable, restoreRate }.

import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { upstreamError, upstreamUnavailable } from '../utils/errors.js';
import { getAccessToken, invalidateAccessToken } from './auth.js';

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;
const REQUEST_TIMEOUT_MS = 20_000;

const endpoint = () => `https://${config.shop}/admin/api/${config.apiVersion}/graphql.json`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function backoff(attempt) {
  const exp = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2)); // "equal jitter"
}

function throttleDelay(body) {
  const cost = body?.extensions?.cost;
  const status = cost?.throttleStatus;
  if (!status) return null;
  const needed = (cost.requestedQueryCost ?? 0) - status.currentlyAvailable;
  if (needed <= 0) return 1000;
  return Math.min(MAX_DELAY_MS, Math.ceil((needed / status.restoreRate) * 1000) + 250);
}

/**
 * Executes a GraphQL operation and returns `data`.
 * @param {string} query
 * @param {object} [variables]
 */
export async function shopifyGraphQL(query, variables = {}) {
  let refreshedToken = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response;
    try {
      response = await fetch(endpoint(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Shopify-Access-Token': await getAccessToken(),
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // DNS failure, connection reset, timeout...
      if (attempt === MAX_ATTEMPTS) throw upstreamUnavailable('Shopify is unreachable', { reason: err.message });
      const wait = backoff(attempt);
      logger.warn('Network error calling Shopify, retrying', { attempt, waitMs: wait, reason: err.message });
      await sleep(wait);
      continue;
    }

    if (response.status === 401 && !refreshedToken) {
      invalidateAccessToken();
      refreshedToken = true;
      attempt--; // a token refresh does not count as a retry
      continue;
    }

    if (response.status === 429 || response.status >= 500) {
      if (attempt === MAX_ATTEMPTS) {
        throw upstreamUnavailable(`Shopify responded with HTTP ${response.status}`);
      }
      const retryAfter = Number(response.headers.get('Retry-After'));
      const wait = retryAfter > 0 ? retryAfter * 1000 : backoff(attempt);
      logger.warn('Shopify rate-limited or failed, retrying', { status: response.status, attempt, waitMs: wait });
      await sleep(wait);
      continue;
    }

    if (!response.ok) {
      throw upstreamError(`Shopify responded with HTTP ${response.status}`, { status: response.status });
    }

    const body = await response.json();

    if (body.errors?.length) {
      const throttled = body.errors.some((e) => e.extensions?.code === 'THROTTLED');
      if (throttled && attempt < MAX_ATTEMPTS) {
        const wait = throttleDelay(body) ?? backoff(attempt);
        logger.warn('GraphQL query throttled, waiting for bucket to refill', { attempt, waitMs: wait });
        await sleep(wait);
        continue;
      }
      throw upstreamError('Shopify GraphQL error', {
        errors: body.errors.map((e) => ({ message: e.message, code: e.extensions?.code, path: e.path })),
      });
    }

    const status = body.extensions?.cost?.throttleStatus;
    logger.debug('GraphQL call ok', {
      cost: body.extensions?.cost?.actualQueryCost,
      available: status?.currentlyAvailable,
    });
    return body.data;
  }

  throw upstreamUnavailable('Shopify request failed after retries');
}
