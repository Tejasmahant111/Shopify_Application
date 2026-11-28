// Inventory operations (Admin API 2026-10).
//
// Stock is not a field on the product or variant. It lives on an InventoryLevel:
// (InventoryItem × Location) → quantities by name ("available", "on_hand", ...).
//
// inventorySetQuantities sets an absolute quantity.
//  - `changeFromQuantity` is REQUIRED in this version (value or explicit null).
//    It is a compare-and-swap check: the write fails with CHANGE_FROM_QUANTITY_STALE
//    if the current quantity is not what the caller expected.
//  - `@idempotent(key:)` is REQUIRED on inventory mutations in this version
//    (verified: omitting it returns "The @idempotent directive is required").
//    It makes a retried request (e.g. after a timeout) apply only once.

export const PRIMARY_LOCATION = /* GraphQL */ `
  query PrimaryLocation {
    location {
      id
      name
      isActive
    }
  }
`;

export const GET_LOCATION = /* GraphQL */ `
  query GetLocation($id: ID!) {
    location(id: $id) {
      id
      name
      isActive
    }
  }
`;

export const INVENTORY_ACTIVATE = /* GraphQL */ `
  mutation InventoryActivate($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $idempotencyKey) {
      inventoryLevel {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

export const INVENTORY_SET_QUANTITIES = /* GraphQL */ `
  mutation InventorySetQuantities($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup {
        reason
        changes {
          name
          delta
          item {
            id
          }
          location {
            id
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;
