// GraphQL documents used for products. Kept in one place so they are easy to
// review and to copy into GraphiQL / Postman.
//
// Query cost note: Shopify limits a single query to 1000 cost points. A connection
// costs roughly `first` × (cost of each node), so products(first: 25) × variants(first: 20)
// stays well below the limit. Products with more than 20 variants are flagged
// with `variantsTruncated` in the API response.

export const PRODUCT_FIELDS = /* GraphQL */ `
  fragment ProductFields on Product {
    id
    legacyResourceId
    title
    handle
    description
    descriptionHtml
    status
    vendor
    productType
    tags
    totalInventory
    createdAt
    updatedAt
    variantsCount {
      count
    }
    variants(first: 20) {
      nodes {
        id
        title
        sku
        price
        compareAtPrice
        inventoryQuantity
        selectedOptions {
          name
          value
        }
        inventoryItem {
          id
          tracked
        }
      }
    }
  }
`;

export const LIST_PRODUCTS = /* GraphQL */ `
  query ListProducts(
    $first: Int
    $after: String
    $last: Int
    $before: String
    $query: String
    $sortKey: ProductSortKeys
    $reverse: Boolean
  ) {
    products(
      first: $first
      after: $after
      last: $last
      before: $before
      query: $query
      sortKey: $sortKey
      reverse: $reverse
    ) {
      nodes {
        ...ProductFields
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }
  ${PRODUCT_FIELDS}
`;

export const GET_PRODUCT = /* GraphQL */ `
  query GetProduct($id: ID!) {
    product(id: $id) {
      ...ProductFields
    }
  }
  ${PRODUCT_FIELDS}
`;

// Cheap existence check used before an update (costs ~1 point).
export const PRODUCT_EXISTS = /* GraphQL */ `
  query ProductExists($id: ID!) {
    product(id: $id) {
      id
    }
  }
`;

// Looks up variants by ID regardless of how many variants the product has,
// so we can (a) check they belong to the product and (b) get their inventory item.
export const VARIANTS_BY_ID = /* GraphQL */ `
  query VariantsById($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        product {
          id
        }
        inventoryItem {
          id
          tracked
        }
      }
    }
  }
`;
