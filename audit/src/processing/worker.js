// Background worker: event_deliveries (queue) → activities.
//
// Ingestion only verifies + stores and replies 200 quickly; all slow work
// (Events API lookups, diffs) happens here. Failures are retried with
// exponential backoff; after MAX_ATTEMPTS a delivery is marked 'dead'
// (dead-letter) and stays visible/re-queueable via /api/deliveries.
//
// Production: replace the polling loop with SQS / Pub/Sub / BullMQ consumers.

import { EventEmitter } from 'node:events';
import { deliveries, activities, snapshots, stores } from '../db/repo.js';
import { normalizeShopify, diffFields, describe } from './normalizers.js';
import { resolveShopifyActor } from './actorResolver.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

export const activityBus = new EventEmitter(); // feeds the live (SSE) dashboard

const MAX_ATTEMPTS = 5;
const POLL_MS = 1000;
const backoffMs = (attempt) => Math.min(5 * 60_000, 2000 * 2 ** (attempt - 1)); // 2s, 4s, 8s, 16s...

// ---- Deployment-window check (IST) --------------------------------------------
function outsideDeployWindow(isoUtc) {
  const m = /^(\d)-(\d) (\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(config.deployWindow);
  if (!m || !isoUtc) return false;
  const ist = new Date(Date.parse(isoUtc) + 330 * 60_000); // UTC+05:30
  const day = ist.getUTCDay() === 0 ? 7 : ist.getUTCDay(); // 1=Mon..7=Sun
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [, d1, d2, h1, m1, h2, m2] = m.map(Number);
  return day < d1 || day > d2 || minutes < h1 * 60 + m1 || minutes > h2 * 60 + m2;
}

function flagsFor(activity) {
  const flags = [];
  if (activity.actor.type === 'unknown') flags.push('unknown_actor');
  if (activity.category === 'themes_code' && outsideDeployWindow(activity.eventTimestamp)) flags.push('outside_deploy_window');
  if (activity.diffStatus === 'out_of_order') flags.push('out_of_order');
  return flags;
}

// ---- Shopify webhook deliveries ------------------------------------------------
async function processShopify(delivery, store) {
  const payload = JSON.parse(delivery.payload);
  const n = normalizeShopify(delivery.topic, payload, delivery.triggered_at);
  if (!n) throw Object.assign(new Error(`Unsupported topic ${delivery.topic}`), { permanent: true });

  const prev = snapshots.get(store.id, n.resourceType, n.resourceId);
  let diffStatus;
  let changed = null;
  let previous = null;
  let updated = null;
  let resourceName = n.resourceName ?? prev?.resource_name ?? null;

  if (n.action === 'deleted') {
    // Delete payloads contain only the id: "before" comes from our snapshot, if any.
    previous = prev ? JSON.parse(prev.fields) : null;
    diffStatus = prev ? 'deleted' : 'not_supplied';
    snapshots.remove(store.id, n.resourceType, n.resourceId);
  } else if (prev && prev.source_updated_at && n.eventTimestamp && n.eventTimestamp < prev.source_updated_at) {
    // Older than what we already have: record it, but don't diff against or overwrite newer state.
    diffStatus = 'out_of_order';
    updated = n.fields;
  } else {
    if (n.action === 'created') {
      diffStatus = 'created';
      updated = n.fields;
      changed = Object.keys(n.fields);
    } else if (prev) {
      const d = diffFields(JSON.parse(prev.fields), n.fields);
      ({ changed, previous, updated } = d);
      diffStatus = changed.length ? 'full' : 'no_field_changes';
    } else {
      diffStatus = 'no_prior_snapshot';
      updated = n.fields;
    }
    snapshots.put({
      storeId: store.id,
      resourceType: n.resourceType,
      resourceId: n.resourceId,
      resourceName,
      fields: n.fields,
      sourceUpdatedAt: n.eventTimestamp,
    });
  }

  const actor = await resolveShopifyActor(store, n);
  return {
    category: n.category,
    action: n.action,
    resourceType: n.resourceType,
    resourceId: n.resourceId,
    resourceName,
    description: describe({ ...n, resourceName, changed: n.action === 'updated' ? changed : null }),
    actor,
    sourceSurface: actor.type === 'app' ? 'App / Admin API' : actor.type === 'staff' ? 'Shopify Admin' : 'Shopify webhook',
    changedFields: n.action === 'updated' ? changed : null,
    previousValues: previous,
    updatedValues: updated,
    diffStatus,
    eventTimestamp: n.eventTimestamp,
  };
}

// ---- CI/CD deployment deliveries ----------------------------------------------
function processDeployment(delivery) {
  const p = JSON.parse(delivery.payload);
  const short = p.commit.sha.slice(0, 7);
  return {
    category: 'themes_code',
    action: p.status === 'success' ? 'deployed' : `deploy_${p.status}`,
    resourceType: 'theme',
    resourceId: p.theme.id ? `gid://shopify/OnlineStoreTheme/${p.theme.id}` : null,
    resourceName: p.theme.name,
    description: `Theme "${p.theme.name}" ${p.status === 'success' ? 'deployed' : `deployment ${p.status}`} from ${p.repository}@${p.branch} (${short}: ${p.commit.message.split('\n')[0].slice(0, 80)})`,
    actor: {
      type: 'deployment',
      id: p.pipeline.run_id ? String(p.pipeline.run_id) : null,
      name: `${p.pipeline.name} (commit by ${p.commit.author})`,
      source: 'CI/CD webhook (HMAC-signed by pipeline)',
    },
    sourceSurface: 'CI/CD pipeline',
    changedFields: p.files_changed?.length ? p.files_changed : null,
    previousValues: p.previous_commit ? { commit: p.previous_commit } : null,
    updatedValues: { commit: p.commit.sha, branch: p.branch, environment: p.environment, files_changed: (p.files_changed ?? []).length },
    diffStatus: 'not_supplied', // file contents are in Git, not in the event
    eventTimestamp: new Date(p.deployed_at).toISOString(),
  };
}

// ---- Loop ------------------------------------------------------------------------
async function processOne(delivery) {
  const store = stores.byId(delivery.store_id);
  const result = delivery.source === 'ci_cd' ? processDeployment(delivery) : await processShopify(delivery, store);
  const activity = {
    ...result,
    storeId: store.id,
    deliveryId: delivery.id,
    sourceEventId: delivery.event_id,
    receivedAt: delivery.received_at,
  };
  activity.flags = flagsFor(activity);
  const inserted = activities.insert(activity);
  deliveries.markProcessed(delivery.id);
  if (inserted) activityBus.emit('activity', { id: inserted.id, storeId: store.id });
  logger.info('Activity recorded', { store: store.shop_domain, topic: delivery.topic, actor: activity.actor.type, diff: activity.diffStatus });
}

async function tick() {
  for (const delivery of deliveries.claimDue(10)) {
    try {
      await processOne(delivery);
    } catch (err) {
      if (err.permanent || delivery.attempts >= MAX_ATTEMPTS) {
        deliveries.markDead(delivery.id, err.message);
        logger.error('Delivery moved to dead-letter', { id: delivery.id, topic: delivery.topic, reason: err.message });
      } else {
        const wait = backoffMs(delivery.attempts);
        deliveries.markRetry(delivery.id, err.message, wait);
        logger.warn('Delivery failed, will retry', { id: delivery.id, attempt: delivery.attempts, waitMs: wait, reason: err.message });
      }
    }
  }
}

export function startWorker() {
  deliveries.recoverStuck();
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // never overlap ticks
    running = true;
    try {
      await tick();
    } catch (err) {
      logger.error('Worker tick failed', { reason: err.message });
    } finally {
      running = false;
    }
  }, POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
