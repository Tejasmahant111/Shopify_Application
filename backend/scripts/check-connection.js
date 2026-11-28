// Smoke test: proves auth works, shows granted scopes and store locations.
// Run: npm run check

import { shopifyGraphQL } from '../src/shopify/client.js';
import { config } from '../src/config.js';

const query = /* GraphQL */ `
  query ConnectionCheck {
    shop {
      name
      myshopifyDomain
    }
    currentAppInstallation {
      accessScopes {
        handle
      }
    }
    locations(first: 10) {
      nodes {
        id
        name
        isActive
      }
    }
    productsCount {
      count
    }
  }
`;

const data = await shopifyGraphQL(query);
console.log(
  JSON.stringify(
    {
      apiVersion: config.apiVersion,
      shop: data.shop,
      scopes: data.currentAppInstallation.accessScopes.map((s) => s.handle),
      locations: data.locations.nodes,
      productsCount: data.productsCount.count,
    },
    null,
    2
  )
);
