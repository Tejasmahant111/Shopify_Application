// Dashboard/API authentication and store-level (tenant) authorisation.
//
// Users come from DASHBOARD_USERS = "name:key:scope|scope;name2:key2:scope"
//   scope "*"                → all stores (administrator; may connect/disconnect stores)
//   scope "shop.myshopify.com" → only that store's logs
// Keys are compared as SHA-256 digests with timingSafeEqual.
// Production: SSO (OIDC) + a users/roles table instead of static keys.

import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { stores } from '../db/repo.js';

const sha = (s) => createHash('sha256').update(s).digest();

const USERS = config.dashboardUsers
  .split(';')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const [name, key, scopes = ''] = entry.split(':');
    const list = scopes.split('|').map((s) => s.trim()).filter(Boolean);
    return { name, keyHash: sha(key), allStores: list.includes('*'), shopDomains: new Set(list) };
  });

function findUser(key) {
  if (!key) return null;
  const h = sha(key);
  return USERS.find((u) => timingSafeEqual(u.keyHash, h)) ?? null;
}

export function requireUser(req, res, next) {
  const header = req.get('Authorization');
  const key =
    (header?.startsWith('Bearer ') ? header.slice(7) : null) ??
    req.get('X-API-Key') ??
    // EventSource and download links cannot send headers; accept ?key= on those routes only.
    (req.path.endsWith('/stream') || req.path.endsWith('/export') ? req.query.key : null);
  const user = findUser(key);
  if (!user) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid API key' } });
  req.user = user;
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user?.allStores) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Administrator access required' } });
  next();
}

/** Store ids this user may see. */
export function allowedStoreIds(user) {
  return stores
    .all()
    .filter((s) => user.allStores || user.shopDomains.has(s.shop_domain))
    .map((s) => s.id);
}
