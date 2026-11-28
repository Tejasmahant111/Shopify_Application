// Turns raw event payloads into a common shape:
//   { category, action, resourceType, resourceId, resourceName, eventTimestamp, fields, eventsApiSubject }
// `fields` is a flat map of the tracked fields, used for before/after diffs.

const stripHtml = (html) =>
  String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const normTags = (tags) =>
  (Array.isArray(tags) ? tags : String(tags ?? '').split(','))
    .map((t) => t.trim())
    .filter(Boolean)
    .sort()
    .join(', ');
const toIso = (s) => (s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null);

// Webhook topic → category / action / resource type
export const SHOPIFY_TOPICS = {
  'products/create': ['products', 'created', 'product'],
  'products/update': ['products', 'updated', 'product'],
  'products/delete': ['products', 'deleted', 'product'],
  'collections/create': ['collections', 'created', 'collection'],
  'collections/update': ['collections', 'updated', 'collection'],
  'collections/delete': ['collections', 'deleted', 'collection'],
  'discounts/create': ['discounts', 'created', 'discount'],
  'discounts/update': ['discounts', 'updated', 'discount'],
  'discounts/delete': ['discounts', 'deleted', 'discount'],
  'themes/create': ['themes_code', 'created', 'theme'],
  'themes/update': ['themes_code', 'updated', 'theme'],
  'themes/publish': ['themes_code', 'published', 'theme'],
  'themes/delete': ['themes_code', 'deleted', 'theme'],
};

// Which scope a topic needs, used when registering subscriptions on connect.
export const TOPIC_SCOPES = {
  read_products: ['PRODUCTS_CREATE', 'PRODUCTS_UPDATE', 'PRODUCTS_DELETE', 'COLLECTIONS_CREATE', 'COLLECTIONS_UPDATE', 'COLLECTIONS_DELETE'],
  read_discounts: ['DISCOUNTS_CREATE', 'DISCOUNTS_UPDATE', 'DISCOUNTS_DELETE'],
  read_themes: ['THEMES_CREATE', 'THEMES_UPDATE', 'THEMES_PUBLISH', 'THEMES_DELETE'],
};

// Tracked fields per resource type (the payloads are REST-style JSON).
const FIELD_MAPPERS = {
  product: (p) => {
    const fields = {
      title: p.title,
      status: p.status,
      vendor: p.vendor,
      product_type: p.product_type,
      handle: p.handle,
      tags: normTags(p.tags),
      description: stripHtml(p.body_html).slice(0, 300),
    };
    for (const v of p.variants ?? []) {
      const k = `variant #${v.id}`;
      fields[`${k} title`] = v.title;
      fields[`${k} price`] = v.price;
      fields[`${k} compare_at_price`] = v.compare_at_price ?? null;
      fields[`${k} sku`] = v.sku ?? null;
      fields[`${k} inventory_quantity`] = v.inventory_quantity ?? null;
    }
    return fields;
  },
  collection: (c) => ({
    title: c.title,
    handle: c.handle,
    description: stripHtml(c.body_html).slice(0, 300),
    sort_order: c.sort_order,
    published_at: c.published_at ?? null,
    rules: c.rules ? JSON.stringify(c.rules) : undefined,
    disjunctive: c.disjunctive,
  }),
  discount: (d) => ({ title: d.title, status: d.status }),
  theme: (t) => ({ name: t.name, role: t.role }),
};

const EVENTS_API_SUBJECT = { product: 'PRODUCT', collection: 'COLLECTION' };
const GID_TYPE = { product: 'Product', collection: 'Collection', discount: 'DiscountNode', theme: 'OnlineStoreTheme' };

export function normalizeShopify(topic, payload, triggeredAt) {
  const mapping = SHOPIFY_TOPICS[topic];
  if (!mapping) return null;
  const [category, action, resourceType] = mapping;
  const numericId = payload.id ?? String(payload.admin_graphql_api_id ?? '').split('/').pop();
  const isDelete = action === 'deleted';

  const fields = isDelete ? null : JSON.parse(JSON.stringify(FIELD_MAPPERS[resourceType](payload))); // drops undefined
  return {
    category,
    action,
    resourceType,
    // Delete payloads carry only the numeric id: build the same GID the other topics
    // use, so snapshots and Events API subjects line up.
    resourceId: payload.admin_graphql_api_id ?? `gid://shopify/${GID_TYPE[resourceType]}/${numericId}`,
    numericId: String(numericId),
    resourceName: payload.title ?? payload.name ?? null,
    // Delete payloads have no timestamp, so fall back to the webhook trigger time.
    eventTimestamp: toIso(payload.updated_at) ?? toIso(payload.created_at) ?? toIso(triggeredAt),
    fields,
    eventsApiSubject: EVENTS_API_SUBJECT[resourceType] ?? null,
  };
}

/** Field-level diff of two flat maps. */
export function diffFields(before, after) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changed = keys.filter((k) => JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after?.[k] ?? null));
  return {
    changed,
    previous: Object.fromEntries(changed.map((k) => [k, before?.[k] ?? null])),
    updated: Object.fromEntries(changed.map((k) => [k, after?.[k] ?? null])),
  };
}

const LABEL = { product: 'Product', collection: 'Collection', discount: 'Discount', theme: 'Theme' };

export function describe({ resourceType, resourceName, numericId, action, changed, extra }) {
  const name = resourceName ? `"${resourceName}"` : `#${numericId}`;
  let text = `${LABEL[resourceType] ?? resourceType} ${name} ${action}`;
  if (changed?.length) {
    const nice = [...new Set(changed.map((f) => f.replace(/^variant #\d+ /, 'variant ')))];
    text += `: ${nice.slice(0, 4).join(', ')}${nice.length > 4 ? ` +${nice.length - 4} more` : ''}`;
  }
  return extra ? `${text} ${extra}` : text;
}
