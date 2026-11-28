// Business logic for products. Routes call these functions; these functions
// call Shopify. Routes never build GraphQL themselves.

import { shopifyGraphQL } from '../shopify/client.js';
import { LIST_PRODUCTS, GET_PRODUCT } from '../graphql/products.js';
import { notFound } from '../utils/errors.js';

/** Accepts a numeric ID ("8123456789") or a GID and always returns the GID. */
export function toProductGid(id) {
  return String(id).startsWith('gid://') ? String(id) : `gid://shopify/Product/${id}`;
}

/** Quotes a value for Shopify's search syntax so user input can't inject extra filters. */
function searchValue(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Builds Shopify's search query string, e.g. `status:active AND vendor:"Nike"`. */
function buildSearchQuery({ status, vendor, productType, search }) {
  const parts = [];
  if (status) parts.push(`status:${status.toLowerCase()}`);
  if (vendor) parts.push(`vendor:${searchValue(vendor)}`);
  if (productType) parts.push(`product_type:${searchValue(productType)}`);
  if (search) parts.push(`title:*${String(search).replace(/[\\"*:()]/g, ' ').trim()}*`);
  return parts.length ? parts.join(' AND ') : null;
}

/** Shapes Shopify's response into the JSON our API returns. */
export function mapProduct(p) {
  return {
    id: p.id,
    numericId: p.legacyResourceId,
    title: p.title,
    handle: p.handle,
    description: p.description,
    descriptionHtml: p.descriptionHtml,
    status: p.status,
    vendor: p.vendor,
    productType: p.productType,
    tags: p.tags,
    totalInventory: p.totalInventory,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    variantsCount: p.variantsCount?.count ?? p.variants.nodes.length,
    variantsTruncated: (p.variantsCount?.count ?? 0) > p.variants.nodes.length,
    variants: p.variants.nodes.map((v) => ({
      id: v.id,
      title: v.title,
      sku: v.sku,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      inventoryQuantity: v.inventoryQuantity,
      inventoryItemId: v.inventoryItem?.id ?? null,
      inventoryTracked: v.inventoryItem?.tracked ?? false,
      options: v.selectedOptions,
    })),
  };
}

/**
 * Cursor pagination. Pass `after` (next page) OR `before` (previous page).
 * Shopify requires `first` with `after`, and `last` with `before`.
 */
export async function listProducts({ limit, after, before, status, vendor, productType, search, sortKey, reverse }) {
  const variables = {
    query: buildSearchQuery({ status, vendor, productType, search }),
    sortKey,
    reverse,
    ...(before ? { last: limit, before } : { first: limit, after: after ?? null }),
  };

  const data = await shopifyGraphQL(LIST_PRODUCTS, variables);
  const { nodes, pageInfo } = data.products;

  return {
    data: nodes.map(mapProduct),
    pageInfo: {
      hasNextPage: pageInfo.hasNextPage,
      hasPreviousPage: pageInfo.hasPreviousPage,
      nextCursor: pageInfo.hasNextPage ? pageInfo.endCursor : null,
      previousCursor: pageInfo.hasPreviousPage ? pageInfo.startCursor : null,
    },
  };
}

export async function getProduct(id) {
  const data = await shopifyGraphQL(GET_PRODUCT, { id: toProductGid(id) });
  if (!data.product) throw notFound(`Product ${id} not found`);
  return mapProduct(data.product);
}
