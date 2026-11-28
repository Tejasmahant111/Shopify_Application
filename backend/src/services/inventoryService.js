// Location resolution and inventory writes.

import { randomUUID } from 'node:crypto';
import { shopifyGraphQL } from '../shopify/client.js';
import { assertNoUserErrors } from '../shopify/userErrors.js';
import { PRIMARY_LOCATION, GET_LOCATION, INVENTORY_ACTIVATE, INVENTORY_SET_QUANTITIES } from '../graphql/inventory.js';
import { config } from '../config.js';
import { badRequest, conflict } from '../utils/errors.js';

let primaryLocationId = null;

/**
 * Which location should stock be written to?
 *  1. the locationId given in the request (validated to exist and be active)
 *  2. SHOPIFY_LOCATION_ID from .env
 *  3. the shop's primary location (cached after the first lookup)
 */
export async function resolveLocationId(requested) {
  const explicit = requested || config.locationId;
  if (explicit) {
    const { location } = await shopifyGraphQL(GET_LOCATION, { id: explicit });
    if (!location) throw badRequest(`Location ${explicit} does not exist`);
    if (!location.isActive) throw badRequest(`Location ${location.name} is not active`);
    return location.id;
  }
  if (!primaryLocationId) {
    const { location } = await shopifyGraphQL(PRIMARY_LOCATION);
    primaryLocationId = location.id;
  }
  return primaryLocationId;
}

/**
 * Sets the "available" quantity of one or more inventory items at a location.
 * @param {Array<{inventoryItemId: string, quantity: number, changeFromQuantity?: number|null}>} items
 * @param {string} locationId
 */
export async function setAvailableQuantities(items, locationId) {
  if (!items.length) return [];

  // An item must be stocked at a location before it can have a quantity there.
  // inventoryActivate is a no-op if it already is.
  for (const { inventoryItemId } of items) {
    const { inventoryActivate } = await shopifyGraphQL(INVENTORY_ACTIVATE, {
      inventoryItemId,
      locationId,
      idempotencyKey: randomUUID(),
    });
    assertNoUserErrors(inventoryActivate, 'inventoryActivate');
  }

  const { inventorySetQuantities } = await shopifyGraphQL(INVENTORY_SET_QUANTITIES, {
    // Same key on every retry of this call → Shopify applies it at most once.
    idempotencyKey: randomUUID(),
    input: {
      name: 'available',
      reason: 'correction',
      quantities: items.map((i) => ({
        inventoryItemId: i.inventoryItemId,
        locationId,
        quantity: i.quantity,
        // Required field. null = skip the compare-and-swap check.
        changeFromQuantity: i.changeFromQuantity ?? null,
      })),
    },
  });
  const stale = inventorySetQuantities.userErrors?.filter((e) => e.code === 'CHANGE_FROM_QUANTITY_STALE');
  if (stale?.length) {
    throw conflict('Inventory changed since it was read; reload the product and retry', stale);
  }
  assertNoUserErrors(inventorySetQuantities, 'inventorySetQuantities');
  return inventorySetQuantities.inventoryAdjustmentGroup?.changes ?? [];
}
