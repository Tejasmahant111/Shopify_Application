// Dashboard API: list/filter, detail, summary, CSV export, live stream, dead-letter view.

import { Router } from 'express';
import { z } from 'zod';
import { activities, deliveries } from '../db/repo.js';
import { allowedStoreIds, requireAdmin } from '../middleware/auth.js';
import { activityBus } from '../processing/worker.js';

export const activitiesRouter = Router();
export const deliveriesRouter = Router();

const filterQuery = z.object({
  storeId: z.coerce.number().int().positive().optional(),
  category: z.string().max(40).optional(),
  action: z.string().max(40).optional(),
  actorType: z.enum(['staff', 'app', 'deployment', 'unknown']).optional(),
  from: z.string().datetime({ offset: true }).optional(), // UTC or with offset (+05:30)
  to: z.string().datetime({ offset: true }).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/** Parses filters and intersects the requested store with the stores the user may see. */
function filters(req) {
  const f = filterQuery.parse(req.query);
  const allowed = allowedStoreIds(req.user);
  const storeIds = f.storeId ? allowed.filter((id) => id === f.storeId) : allowed;
  return {
    ...f,
    storeIds,
    from: f.from && new Date(f.from).toISOString(),
    to: f.to && new Date(f.to).toISOString(),
    limit: f.pageSize,
    offset: (f.page - 1) * f.pageSize,
  };
}

const IST = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
export const toIst = (iso) => (iso ? `${IST.format(new Date(iso)).replace(',', '')} IST` : '');

activitiesRouter.get('/', (req, res) => {
  const f = filters(req);
  const { items, total } = activities.search(f);
  res.json({
    data: items.map((a) => ({ ...a, event_time_ist: toIst(a.event_timestamp_utc), received_time_ist: toIst(a.received_at_utc) })),
    pagination: { page: f.page, pageSize: f.pageSize, total, totalPages: Math.ceil(total / f.pageSize) },
  });
});

activitiesRouter.get('/summary', (req, res) => {
  res.json({ data: activities.summary(filters(req)) });
});

// CSV export of the current filter (max 10 000 rows).
activitiesRouter.get('/export', (req, res) => {
  const f = { ...filters(req), limit: 10_000, offset: 0 };
  const { items } = activities.search(f);
  const cols = [
    ['event_time_ist', (a) => toIst(a.event_timestamp_utc)],
    ['event_timestamp_utc', (a) => a.event_timestamp_utc],
    ['received_at_utc', (a) => a.received_at_utc],
    ['store', (a) => a.shop_domain],
    ['category', (a) => a.category],
    ['action', (a) => a.action],
    ['resource_type', (a) => a.resource_type],
    ['resource_id', (a) => a.resource_id],
    ['resource_name', (a) => a.resource_name],
    ['description', (a) => a.description],
    ['actor_type', (a) => a.actor_type],
    ['actor_name', (a) => a.actor_name ?? 'Unknown / not supplied by event source'],
    ['actor_source', (a) => a.actor_source],
    ['source_surface', (a) => a.source_surface],
    ['changed_fields', (a) => (a.changed_fields ?? []).join(' | ')],
    ['diff_status', (a) => a.diff_status],
    ['flags', (a) => a.flags.join(' | ')],
  ];
  // Quote every cell; prefix formula-like values so spreadsheets don't execute them (CSV injection).
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = [cols.map(([h]) => h).join(','), ...items.map((a) => cols.map(([, fn]) => cell(fn(a))).join(','))].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="activity-log-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + csv);
});

// Server-Sent Events: pushes the id of each new activity the user is allowed to see.
activitiesRouter.get('/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const onActivity = ({ id, storeId }) => {
    if (allowedStoreIds(req.user).includes(storeId)) res.write(`event: activity\ndata: ${JSON.stringify({ id })}\n\n`);
  };
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  activityBus.on('activity', onActivity);
  req.on('close', () => {
    clearInterval(ping);
    activityBus.off('activity', onActivity);
  });
});

activitiesRouter.get('/:id', (req, res) => {
  const id = Number(req.params.id);
  const a = Number.isInteger(id) ? activities.byId(id, allowedStoreIds(req.user)) : null;
  // 404 (not 403) for other tenants' records, so ids don't reveal what exists.
  if (!a) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Activity not found' } });
  res.json({
    data: {
      ...a,
      raw_payload: JSON.parse(a.raw_payload),
      event_time_ist: toIst(a.event_timestamp_utc),
      received_time_ist: toIst(a.received_at_utc),
      ingestion_delay_seconds:
        a.event_timestamp_utc && Math.round((Date.parse(a.received_at_utc) - Date.parse(a.event_timestamp_utc)) / 100) / 10,
    },
  });
});

// ---- Dead-letter / delivery inspection (admin) ------------------------------------
deliveriesRouter.get('/', requireAdmin, (req, res) => {
  const status = ['pending', 'processing', 'processed', 'dead'].includes(req.query.status) ? req.query.status : null;
  res.json({ data: deliveries.list({ status, storeIds: allowedStoreIds(req.user) }) });
});
deliveriesRouter.post('/:id/retry', requireAdmin, (req, res) => {
  const { changes } = deliveries.requeue(Number(req.params.id));
  res.status(changes ? 202 : 404).json({ requeued: Boolean(changes) });
});
