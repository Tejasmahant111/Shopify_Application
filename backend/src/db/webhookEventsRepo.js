// All SQL for webhook events lives here.

import { db } from './database.js';

const insertEvent = db.prepare(`
  INSERT INTO webhook_events
    (event_id, webhook_id, topic, shop_domain, api_version, resource_id, resource_title,
     resource_updated_at, triggered_at, received_at, last_delivery_at, payload)
  VALUES
    (:eventId, :webhookId, :topic, :shopDomain, :apiVersion, :resourceId, :resourceTitle,
     :resourceUpdatedAt, :triggeredAt, :now, :now, :payload)
  ON CONFLICT (event_id) DO UPDATE SET
    delivery_count   = delivery_count + 1,
    last_delivery_at = excluded.last_delivery_at
  RETURNING delivery_count
`);

// Upsert that only applies when the incoming event is newer than what we have.
const upsertProductState = db.prepare(`
  INSERT INTO product_sync_state
    (product_id, title, status, vendor, variants_count, shopify_updated_at, last_event_id, synced_at)
  VALUES
    (:productId, :title, :status, :vendor, :variantsCount, :updatedAt, :eventId, :now)
  ON CONFLICT (product_id) DO UPDATE SET
    title = excluded.title,
    status = excluded.status,
    vendor = excluded.vendor,
    variants_count = excluded.variants_count,
    shopify_updated_at = excluded.shopify_updated_at,
    last_event_id = excluded.last_event_id,
    synced_at = excluded.synced_at
  WHERE excluded.shopify_updated_at > product_sync_state.shopify_updated_at
`);

/**
 * Records a products/update event exactly once.
 * @returns {{ duplicate: boolean, deliveryCount: number, stateUpdated: boolean }}
 */
export function recordProductUpdate(event) {
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    // node:sqlite rejects named parameters the statement doesn't use, so pass exactly these.
    const { delivery_count: deliveryCount } = insertEvent.get({
      eventId: event.eventId,
      webhookId: event.webhookId,
      topic: event.topic,
      shopDomain: event.shopDomain,
      apiVersion: event.apiVersion,
      resourceId: event.resourceId,
      resourceTitle: event.resourceTitle,
      resourceUpdatedAt: event.resourceUpdatedAt,
      triggeredAt: event.triggeredAt,
      payload: event.payload,
      now,
    });
    const duplicate = deliveryCount > 1;

    let stateUpdated = false;
    if (!duplicate) {
      const result = upsertProductState.run({
        productId: event.resourceId,
        title: event.resourceTitle,
        status: event.status,
        vendor: event.vendor,
        variantsCount: event.variantsCount,
        updatedAt: event.resourceUpdatedAt,
        eventId: event.eventId,
        now,
      });
      stateUpdated = result.changes > 0;
    }
    db.exec('COMMIT');
    return { duplicate, deliveryCount, stateUpdated };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const listStmt = db.prepare(`
  SELECT id, event_id, topic, shop_domain, resource_id, resource_title, resource_updated_at,
         triggered_at, received_at, delivery_count, last_delivery_at
  FROM webhook_events ORDER BY id DESC LIMIT ?
`);
export const listWebhookEvents = (limit = 50) => listStmt.all(limit);

const stateStmt = db.prepare(`SELECT * FROM product_sync_state ORDER BY synced_at DESC LIMIT ?`);
export const listProductSyncState = (limit = 50) => stateStmt.all(limit);
