// Business logic for products. Routes call these functions; these functions
// call Shopify. Routes never build GraphQL themselves.

import { shopifyGraphQL } from '../shopify/client.js';
import { assertNoUserErrors } from '../shopify/userErrors.js';
import { LIST_PRODUCTS, GET_PRODUCT, PRODUCT_EXISTS, VARIANTS_BY_ID } from '../graphql/products.js';
import {
  PRODUCT_CREATE,
  PRODUCT_UPDATE,
  PRODUCT_DELETE,
  VARIANTS_BULK_CREATE,
  VARIANTS_BULK_UPDATE,
} from '../graphql/productMutations.js';
import { resolveLocationId, setAvailableQuantities } from './inventoryService.js';
import { AppError, notFound, unprocessable } from '../utils/errors.js';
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

/**
 * Builds the variant fields shared by create and update. Only fields that were
 * sent are included, so an update never blanks out something the client omitted.
 * `track` turns on inventory tracking (needed for stock quantities to matter).
 */
function variantFields(v, { track = false } = {}) {
  const fields = {};
  if (v.price !== undefined) fields.price = v.price;
  if (v.compareAtPrice !== undefined) fields.compareAtPrice = v.compareAtPrice; // null clears it
  if (v.sku !== undefined || track) {
    fields.inventoryItem = {
      ...(v.sku !== undefined && { sku: v.sku }),
      ...(track && { tracked: true }),
    };
  }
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
          ...variantFields(v, { track: true }),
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
        variants: [{ id: placeholder.id, ...variantFields(v, { track: true }) }],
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

export function toVariantGid(id) {
  return String(id).startsWith('gid://') ? String(id) : `gid://shopify/ProductVariant/${id}`;
}

const PRODUCT_FIELD_NAMES = ['title', 'vendor', 'productType', 'tags', 'status'];

/**
 * Updates a product in up to three independent steps:
 *  1. productUpdate              → title, description, vendor, type, tags, status
 *  2. productVariantsBulkUpdate  → price, compare-at price, SKU
 *  3. inventorySetQuantities     → stock at a location (optional compare-and-swap)
 *
 * Shopify has no multi-mutation transaction. All input is validated (including
 * variant ownership) BEFORE the first write; if a later step still fails, the
 * error lists which steps were already applied so the client can decide what to do.
 */
export async function updateProduct(id, input) {
  const productId = toProductGid(id);

  // --- Pre-flight checks (no writes yet) ---------------------------------------
  const { product } = await shopifyGraphQL(PRODUCT_EXISTS, { id: productId });
  if (!product) throw notFound(`Product ${id} not found`);

  const variants = (input.variants ?? []).map((v) => ({ ...v, id: toVariantGid(v.id) }));
  const inventoryItemByVariant = new Map();
  const alreadyTracked = new Set();
  if (variants.length) {
    const { nodes } = await shopifyGraphQL(VARIANTS_BY_ID, { ids: variants.map((v) => v.id) });
    const problems = [];
    variants.forEach((v, i) => {
      const node = nodes[i];
      if (!node?.id) problems.push({ field: `variants.${i}.id`, message: `Variant ${v.id} not found` });
      else if (node.product.id !== productId) {
        problems.push({ field: `variants.${i}.id`, message: `Variant ${v.id} belongs to a different product` });
      } else {
        inventoryItemByVariant.set(v.id, node.inventoryItem.id);
        if (node.inventoryItem.tracked) alreadyTracked.add(v.id);
      }
    });
    if (problems.length) throw unprocessable('Invalid variants', problems);
  }

  const stockChanges = variants.filter((v) => v.inventoryQuantity !== undefined);
  const locationId = stockChanges.length ? await resolveLocationId(input.locationId) : null;

  // --- Writes ---------------------------------------------------------------------
  const applied = [];
  try {
    const productFields = Object.fromEntries(
      PRODUCT_FIELD_NAMES.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])
    );
    if (input.description !== undefined) productFields.descriptionHtml = input.description;
    if (Object.keys(productFields).length) {
      const { productUpdate } = await shopifyGraphQL(PRODUCT_UPDATE, { product: { id: productId, ...productFields } });
      assertNoUserErrors(productUpdate, 'productUpdate');
      applied.push('productUpdate');
    }

    const variantUpdates = variants
      .map((v) => ({
        id: v.id,
        // Only switch tracking on if a stock change needs it and it is currently off.
        ...variantFields(v, { track: v.inventoryQuantity !== undefined && !alreadyTracked.has(v.id) }),
      }))
      .filter((v) => Object.keys(v).length > 1); // more than just the id
    if (variantUpdates.length) {
      const { productVariantsBulkUpdate } = await shopifyGraphQL(VARIANTS_BULK_UPDATE, {
        productId,
        variants: variantUpdates,
      });
      assertNoUserErrors(productVariantsBulkUpdate, 'productVariantsBulkUpdate');
      applied.push('productVariantsBulkUpdate');
    }

    if (stockChanges.length) {
      await setAvailableQuantities(
        stockChanges.map((v) => ({
          inventoryItemId: inventoryItemByVariant.get(v.id),
          quantity: v.inventoryQuantity,
          changeFromQuantity: v.expectedQuantity, // undefined → null → no CAS check
        })),
        locationId
      );
      applied.push('inventorySetQuantities');
    }
  } catch (err) {
    if (err instanceof AppError && applied.length) {
      err.details = { appliedSteps: applied, errors: err.details };
    }
    throw err;
  }

  logger.info('Product updated', { productId, steps: applied, locationId });
  return getProduct(productId);
}
