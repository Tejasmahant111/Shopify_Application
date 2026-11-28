// Registers (or re-points) the PRODUCTS_UPDATE webhook subscription for this app.
//
// Usage: npm run webhook:register -- https://<public-host>
// The path /api/webhooks/products-update is appended automatically.
//
// In production the subscription would normally be declared in the app's
// configuration (shopify.app.toml → [webhooks]) and deployed with the Shopify CLI.
// Doing it through the API here keeps the setup self-contained for a dev store.

import { shopifyGraphQL } from '../src/shopify/client.js';

const base = process.argv[2];
if (!base || !/^https:\/\//.test(base)) {
  console.error('Usage: npm run webhook:register -- https://your-public-host');
  process.exit(1);
}
const uri = `${base.replace(/\/+$/, '')}/api/webhooks/products-update`;

const { webhookSubscriptions } = await shopifyGraphQL(/* GraphQL */ `
  query {
    webhookSubscriptions(first: 50, topics: [PRODUCTS_UPDATE]) {
      nodes {
        id
        uri
      }
    }
  }
`);

// Remove old subscriptions for this topic (e.g. from a previous tunnel URL).
for (const sub of webhookSubscriptions.nodes) {
  if (sub.uri === uri) {
    console.log('Already registered:', sub.id, uri);
    process.exit(0);
  }
  const { webhookSubscriptionDelete } = await shopifyGraphQL(
    /* GraphQL */ `
      mutation ($id: ID!) {
        webhookSubscriptionDelete(id: $id) {
          deletedWebhookSubscriptionId
          userErrors {
            message
          }
        }
      }
    `,
    { id: sub.id }
  );
  console.log('Removed old subscription', sub.uri, webhookSubscriptionDelete.userErrors);
}

const { webhookSubscriptionCreate } = await shopifyGraphQL(
  /* GraphQL */ `
    mutation ($uri: String!) {
      webhookSubscriptionCreate(topic: PRODUCTS_UPDATE, webhookSubscription: { uri: $uri, format: JSON }) {
        webhookSubscription {
          id
          topic
          uri
          apiVersion {
            handle
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `,
  { uri }
);

if (webhookSubscriptionCreate.userErrors.length) {
  console.error('Shopify rejected the subscription:', webhookSubscriptionCreate.userErrors);
  process.exit(1);
}
console.log('Registered:', webhookSubscriptionCreate.webhookSubscription);
