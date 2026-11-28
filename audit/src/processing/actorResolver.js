// Actor attribution.
//
// Resource webhooks (products/update, ...) do NOT say who made the change.
// Shopify's Events API often does: each Event has attributeToApp / attributeToUser,
// appTitle and (BasicEvent) author. We look for the event on the same subject
// closest in time to the change and only accept a match within a tight window.
// When nothing matches we return 'unknown' with the reason. We never guess.

import { storeGraphQL } from '../shopify/storeClient.js';
import { logger } from '../utils/logger.js';

const MATCH_WINDOW_MS = 120_000;

// Verified on 2026-10: the `subject_id:` search filter is ignored by the events
// query, so we narrow by subject type + time window in the query and then match
// the exact subjectId in code (otherwise another resource's event could be used).
const EVENTS_QUERY = /* GraphQL */ `
  query SubjectEvents($query: String!) {
    events(first: 100, sortKey: CREATED_AT, reverse: true, query: $query) {
      nodes {
        id
        createdAt
        message
        appTitle
        attributeToApp
        attributeToUser
        ... on BasicEvent {
          action
          author
          arguments
          subjectId
        }
      }
    }
  }
`;

export const UNKNOWN = (reason) => ({ type: 'unknown', id: null, name: null, source: reason });

function actionMatches(ourAction, eventAction) {
  if (ourAction === 'created') return eventAction === 'create';
  if (ourAction === 'deleted') return eventAction === 'destroy';
  return eventAction !== 'create' && eventAction !== 'destroy'; // update, status_changed, published, ...
}

/** Extracts the API client id from BasicEvent.arguments: [..., "api_client_id", 12345]. */
function apiClientId(args) {
  if (!Array.isArray(args)) return null;
  const i = args.indexOf('api_client_id');
  return i >= 0 && args[i + 1] != null ? String(args[i + 1]) : null;
}

export async function resolveShopifyActor(store, normalized) {
  if (!normalized.eventsApiSubject) {
    return UNKNOWN('Not supplied: this webhook has no actor and the Events API does not cover this resource type');
  }
  if (!normalized.eventTimestamp) return UNKNOWN('Not supplied: event has no timestamp to correlate');

  const target = Date.parse(normalized.eventTimestamp);
  const from = new Date(target - MATCH_WINDOW_MS).toISOString();
  const to = new Date(target + MATCH_WINDOW_MS).toISOString();

  let nodes;
  try {
    const data = await storeGraphQL(store, EVENTS_QUERY, {
      query: `subject_type:${normalized.eventsApiSubject} AND created_at:>='${from}' AND created_at:<='${to}'`,
    });
    nodes = data.events.nodes;
  } catch (err) {
    logger.warn('Events API lookup failed', { shop: store.shop_domain, reason: err.message });
    throw err; // transient: let the worker retry the delivery
  }

  const match = nodes
    .filter((e) => e.subjectId === normalized.resourceId) // exact resource only
    .filter((e) => actionMatches(normalized.action, e.action))
    .map((e) => ({ e, distance: Math.abs(Date.parse(e.createdAt) - target) }))
    .filter((x) => x.distance <= MATCH_WINDOW_MS)
    .sort((a, b) => a.distance - b.distance)[0]?.e;

  if (!match) {
    return UNKNOWN(
      normalized.action === 'updated'
        ? 'Not supplied: the webhook has no actor, and Shopify\'s Events API does not record ordinary edits (only create/delete/publish/status changes)'
        : 'Unknown: no matching Shopify Events API entry for this resource within ±2 min'
    );
  }

  const via = `Shopify Events API (${match.action} at ${match.createdAt})`;
  if (match.attributeToApp || (match.appTitle && match.author === match.appTitle)) {
    return { type: 'app', id: apiClientId(match.arguments), name: match.appTitle ?? match.author, source: via };
  }
  if (match.attributeToUser) {
    return { type: 'staff', id: null, name: match.author ?? null, source: match.author ? via : `${via}; staff name not exposed` };
  }
  if (match.author) {
    // Named author without an app/user flag (e.g. "Shopify Test Data"): report the name, not a type we can't prove.
    return { type: 'unknown', id: null, name: match.author, source: `${via}; author named but actor type not stated` };
  }
  return UNKNOWN(`Unknown: matching event found but it carries no actor (${via})`);
}
