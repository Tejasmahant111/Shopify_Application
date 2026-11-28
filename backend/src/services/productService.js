// Business logic for products. Routes call these functions; these functions
// call Shopify. Routes never build GraphQL themselves.

import { shopifyGraphQL } from '../shopify/client.js';
import { assertNoUserErrors } from '../shopify/userErrors.js';
import { LIST_PRODUCTS, GET_PRODUCT } from '../graphql/products.js';
import { PRODUCT_CREATE, PRODUCT_DELETE, VARIANTS_BULK_CREATE, VARIANTS_BULK_UPDATE } from '../graphql/productMutations.js';
import { resolveLocationId, setAvailableQuantities } from './inventoryService.js';
import { notFound } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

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

/** Builds the variant fields shared by create and update. */
function variantFields(v) {
  const fields = { price: v.price };
  if (v.compareAtPrice !== undefined) fields.compareAtPrice = v.compareAtPrice; // null clears it
  if (v.sku !== undefined) fields.inventoryItem = { sku: v.sku, tracked: true };
  else fields.inventoryItem = { tracked: true };
  return fields;
}

/**
 * Creates a product in up to three steps:
 *  1. productCreate              → product + options (Shopify adds one placeholder variant)
 *  2a. with options:    productVariantsBulkCreate (REMOVE_STANDALONE_VARIANT) → real variants
 *                       with price, SKU and initial stock at the location
 *  2b. without options: productVariantsBulkUpdate on the placeholder variant (price, SKU),
 *                       then inventorySetQuantities for its stock
 * If step 2 fails the product from step 1 is deleted, so no half-created product is left.
 */
export async function createProduct(input) {
  const locationId = await resolveLocationId(input.locationId);

  const { productCreate } = await shopifyGraphQL(PRODUCT_CREATE, {
    product: {
      title: input.title,
      descriptionHtml: input.description,
      vendor: input.vendor,
      productType: input.productType,
      tags: input.tags,
      status: input.status,
      productOptions: input.options?.map((o) => ({
        name: o.name,
        values: o.values.map((name) => ({ name })),
      })),
    },
  });
  assertNoUserErrors(productCreate, 'productCreate');
  const productId = productCreate.product.id;

  try {
    if (input.options?.length) {
      const { productVariantsBulkCreate } = await shopifyGraphQL(VARIANTS_BULK_CREATE, {
        productId,
        strategy: 'REMOVE_STANDALONE_VARIANT',
        variants: input.variants.map((v) => ({
          ...variantFields(v),
          optionValues: Object.entries(v.options).map(([optionName, name]) => ({ optionName, name })),
          inventoryQuantities: [{ locationId, availableQuantity: v.inventoryQuantity ?? 0 }],
        })),
      });
      assertNoUserErrors(productVariantsBulkCreate, 'productVariantsBulkCreate');
    } else {
      const [v] = input.variants;
      const placeholder = productCreate.product.variants.nodes[0];
      const { productVariantsBulkUpdate } = await shopifyGraphQL(VARIANTS_BULK_UPDATE, {
        productId,
        variants: [{ id: placeholder.id, ...variantFields(v) }],
      });
      assertNoUserErrors(productVariantsBulkUpdate, 'productVariantsBulkUpdate');

      await setAvailableQuantities(
        [{ inventoryItemId: placeholder.inventoryItem.id, quantity: v.inventoryQuantity ?? 0 }],
        locationId
      );
    }
  } catch (err) {
    // Compensating action: roll back step 1 so a retry doesn't create a duplicate.
    logger.warn('Variant setup failed, deleting partially created product', { productId, reason: err.message });
    await shopifyGraphQL(PRODUCT_DELETE, { input: { id: productId } }).catch((cleanupErr) =>
      logger.error('Rollback failed, product must be removed manually', { productId, reason: cleanupErr.message })
    );
    throw err;
  }

  logger.info('Product created', { productId, variants: input.variants.length, locationId });
  return getProduct(productId);
}
