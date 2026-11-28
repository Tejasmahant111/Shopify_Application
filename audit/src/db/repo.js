// All SQL in one place. node:sqlite rejects unused named parameters, so every
// call passes exactly the parameters its statement uses.

import { db } from './database.js';

const now = () => new Date().toISOString();
const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

// ---------------------------------------------------------------- stores
export const stores = {
  upsertConnected({ shopDomain, storeName, credentialsEncrypted, grantedScopes, webhookTopics }) {
    return db
      .prepare(
        `INSERT INTO stores (shop_domain, store_name, installation_status, credentials_encrypted, granted_scopes, webhook_topics, connected_at)
         VALUES (:shopDomain, :storeName, 'active', :cred, :scopes, :topics, :now)
         ON CONFLICT (shop_domain) DO UPDATE SET
           store_name = excluded.store_name, installation_status = 'active',
           credentials_encrypted = excluded.credentials_encrypted, granted_scopes = excluded.granted_scopes,
           webhook_topics = excluded.webhook_topics, connected_at = excluded.connected_at, disconnected_at = NULL
         RETURNING *`
      )
      .get({ shopDomain, storeName, cred: credentialsEncrypted, scopes: grantedScopes, topics: json(webhookTopics), now: now() });
  },
  markDisconnected(id) {
    db.prepare(
      `UPDATE stores SET installation_status = 'disconnected', credentials_encrypted = NULL, webhook_topics = '[]', disconnected_at = ? WHERE id = ?`
    ).run(now(), id);
  },
  byDomain: (shopDomain) => db.prepare('SELECT * FROM stores WHERE shop_domain = ?').get(shopDomain),
  byId: (id) => db.prepare('SELECT * FROM stores WHERE id = ?').get(id),
  all: () => db.prepare('SELECT * FROM stores ORDER BY store_name').all(),
};

// ---------------------------------------------------------------- deliveries (queue)
export const deliveries = {
  /** Inserts once per (store, source, event_id). Returns { id, duplicate }. */
  enqueue({ storeId, source, topic, eventId, deliveryId, triggeredAt, payload, delayMs = 0 }) {
    const received = now();
    const row = db
      .prepare(
        `INSERT INTO event_deliveries (store_id, source, topic, event_id, delivery_id, triggered_at, received_at, payload, next_attempt_at)
         VALUES (:storeId, :source, :topic, :eventId, :deliveryId, :triggeredAt, :received, :payload, :nextAttempt)
         ON CONFLICT (store_id, source, event_id) DO UPDATE SET duplicate_count = duplicate_count + 1
         RETURNING id, duplicate_count`
      )
      .get({
        storeId,
        source,
        topic,
        eventId,
        deliveryId,
        triggeredAt,
        received,
        payload,
        nextAttempt: new Date(Date.now() + delayMs).toISOString(),
      });
    return { id: row.id, duplicate: row.duplicate_count > 0 };
  },

  /** Atomically claims due work so two workers can never process the same row. */
  claimDue(limit = 10) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db
        .prepare(`SELECT * FROM event_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?`)
        .all(now(), limit);
      const claim = db.prepare(`UPDATE event_deliveries SET status = 'processing', attempts = attempts + 1 WHERE id = ?`);
      for (const r of rows) claim.run(r.id);
      db.exec('COMMIT');
      return rows.map((r) => ({ ...r, attempts: r.attempts + 1 }));
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },
  markProcessed: (id) =>
    db.prepare(`UPDATE event_deliveries SET status = 'processed', processed_at = ?, last_error = NULL WHERE id = ?`).run(now(), id),
  markRetry: (id, error, delayMs) =>
    db
      .prepare(`UPDATE event_deliveries SET status = 'pending', last_error = ?, next_attempt_at = ? WHERE id = ?`)
      .run(error, new Date(Date.now() + delayMs).toISOString(), id),
  markDead: (id, error) => db.prepare(`UPDATE event_deliveries SET status = 'dead', last_error = ? WHERE id = ?`).run(error, id),
  requeue: (id) =>
    db
      .prepare(`UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE id = ? AND status = 'dead'`)
      .run(now(), id),
  /** Rows left in 'processing' by a crash are put back in the queue on startup. */
  recoverStuck: () => db.prepare(`UPDATE event_deliveries SET status = 'pending' WHERE status = 'processing'`).run(),
  list: ({ status, storeIds, limit = 50 }) =>
    db
      .prepare(
        `SELECT d.id, d.store_id, s.shop_domain, d.source, d.topic, d.event_id, d.received_at, d.status, d.attempts,
                d.duplicate_count, d.last_error, d.processed_at
         FROM event_deliveries d JOIN stores s ON s.id = d.store_id
         WHERE (:status IS NULL OR d.status = :status) AND d.store_id IN (SELECT value FROM json_each(:storeIds))
         ORDER BY d.id DESC LIMIT :limit`
      )
      .all({ status: status ?? null, storeIds: JSON.stringify(storeIds), limit }),
};

// ---------------------------------------------------------------- snapshots
export const snapshots = {
  get: (storeId, resourceType, resourceId) =>
    db
      .prepare('SELECT * FROM resource_snapshots WHERE store_id = ? AND resource_type = ? AND resource_id = ?')
      .get(storeId, resourceType, resourceId),
  put({ storeId, resourceType, resourceId, resourceName, fields, sourceUpdatedAt }) {
    db.prepare(
      `INSERT INTO resource_snapshots (store_id, resource_type, resource_id, resource_name, fields, source_updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (store_id, resource_type, resource_id) DO UPDATE SET
         resource_name = excluded.resource_name, fields = excluded.fields, source_updated_at = excluded.source_updated_at`
    ).run(storeId, resourceType, resourceId, resourceName, JSON.stringify(fields), sourceUpdatedAt);
  },
  remove: (storeId, resourceType, resourceId) =>
    db
      .prepare('DELETE FROM resource_snapshots WHERE store_id = ? AND resource_type = ? AND resource_id = ?')
      .run(storeId, resourceType, resourceId),
};

// ---------------------------------------------------------------- activities
const ACTIVITY_COLUMNS = `a.*, s.store_name, s.shop_domain`;

function activityFilters(f) {
  const where = ['a.store_id IN (SELECT value FROM json_each(:storeIds))'];
  const params = { storeIds: JSON.stringify(f.storeIds) };
  if (f.category) (where.push('a.category = :category'), (params.category = f.category));
  if (f.action) (where.push('a.action = :action'), (params.action = f.action));
  if (f.actorType) (where.push('a.actor_type = :actorType'), (params.actorType = f.actorType));
  if (f.from) (where.push('a.event_timestamp_utc >= :from'), (params.from = f.from));
  if (f.to) (where.push('a.event_timestamp_utc <= :to'), (params.to = f.to));
  if (f.q) {
    where.push(
      "(a.resource_name LIKE :q ESCAPE '\\' OR a.resource_id LIKE :q ESCAPE '\\' OR a.description LIKE :q ESCAPE '\\')"
    );
    params.q = `%${f.q.replace(/[%_]/g, (c) => '\\' + c)}%`;
  }
  return { sql: where.join(' AND '), params };
}

const parseActivity = (row) =>
  row && {
    ...row,
    changed_fields: JSON.parse(row.changed_fields ?? 'null'),
    previous_values: JSON.parse(row.previous_values ?? 'null'),
    updated_values: JSON.parse(row.updated_values ?? 'null'),
    flags: JSON.parse(row.flags ?? '[]'),
  };

export const activities = {
  insert(a) {
    return db
      .prepare(
        `INSERT INTO activities (store_id, delivery_id, source_event_id, category, action, resource_type, resource_id, resource_name,
           description, actor_type, actor_id, actor_name, actor_source, source_surface, changed_fields, previous_values,
           updated_values, diff_status, flags, event_timestamp_utc, received_at_utc, processed_at_utc)
         VALUES (:storeId, :deliveryId, :sourceEventId, :category, :action, :resourceType, :resourceId, :resourceName,
           :description, :actorType, :actorId, :actorName, :actorSource, :sourceSurface, :changedFields, :previousValues,
           :updatedValues, :diffStatus, :flags, :eventTimestamp, :receivedAt, :processedAt)
         ON CONFLICT (delivery_id) DO NOTHING
         RETURNING id`
      )
      .get({
        storeId: a.storeId,
        deliveryId: a.deliveryId,
        sourceEventId: a.sourceEventId,
        category: a.category,
        action: a.action,
        resourceType: a.resourceType,
        resourceId: a.resourceId ?? null,
        resourceName: a.resourceName ?? null,
        description: a.description,
        actorType: a.actor.type,
        actorId: a.actor.id ?? null,
        actorName: a.actor.name ?? null,
        actorSource: a.actor.source,
        sourceSurface: a.sourceSurface,
        changedFields: json(a.changedFields),
        previousValues: json(a.previousValues),
        updatedValues: json(a.updatedValues),
        diffStatus: a.diffStatus,
        flags: json(a.flags ?? []),
        eventTimestamp: a.eventTimestamp ?? null,
        receivedAt: a.receivedAt,
        processedAt: now(),
      });
  },

  search(f) {
    const { sql, params } = activityFilters(f);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM activities a WHERE ${sql}`).get(params).n;
    const items = db
      .prepare(
        `SELECT ${ACTIVITY_COLUMNS} FROM activities a JOIN stores s ON s.id = a.store_id
         WHERE ${sql} ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT :limit OFFSET :offset`
      )
      .all({ ...params, limit: f.limit, offset: f.offset })
      .map(parseActivity);
    return { items, total };
  },

  byId: (id, storeIds) =>
    parseActivity(
      db
        .prepare(
          `SELECT ${ACTIVITY_COLUMNS}, d.payload AS raw_payload, d.topic, d.duplicate_count, d.attempts
           FROM activities a JOIN stores s ON s.id = a.store_id JOIN event_deliveries d ON d.id = a.delivery_id
           WHERE a.id = ? AND a.store_id IN (SELECT value FROM json_each(?))`
        )
        .get(id, JSON.stringify(storeIds))
    ),

  summary(f) {
    const { sql, params } = activityFilters(f);
    const one = (q) => db.prepare(q).get(params);
    const many = (q) => db.prepare(q).all(params);
    return {
      total: one(`SELECT COUNT(*) n FROM activities a WHERE ${sql}`).n,
      last24h: db
        .prepare(`SELECT COUNT(*) n FROM activities a WHERE ${sql} AND a.event_timestamp_utc >= :since`)
        .get({ ...params, since: new Date(Date.now() - 864e5).toISOString() }).n,
      unknownActor: one(`SELECT COUNT(*) n FROM activities a WHERE ${sql} AND a.actor_type = 'unknown'`).n,
      byCategory: many(`SELECT category, COUNT(*) n FROM activities a WHERE ${sql} GROUP BY category ORDER BY n DESC`),
      byActorType: many(`SELECT actor_type, COUNT(*) n FROM activities a WHERE ${sql} GROUP BY actor_type ORDER BY n DESC`),
      byStore: many(
        `SELECT s.store_name, COUNT(*) n FROM activities a JOIN stores s ON s.id = a.store_id WHERE ${sql} GROUP BY s.id ORDER BY n DESC`
      ),
      avgDelaySeconds: one(
        `SELECT ROUND(AVG((julianday(a.received_at_utc) - julianday(a.event_timestamp_utc)) * 86400), 1) v
         FROM activities a WHERE ${sql} AND a.event_timestamp_utc IS NOT NULL`
      ).v,
      deadDeliveries: db
        .prepare(`SELECT COUNT(*) n FROM event_deliveries WHERE status = 'dead' AND store_id IN (SELECT value FROM json_each(?))`)
        .get(params.storeIds).n,
    };
  },

  purgeOlderThan: (isoDate) => db.prepare('DELETE FROM activities WHERE event_timestamp_utc < ?').run(isoDate),
};
