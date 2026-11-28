// Connects a store through the API (same as POST /api/stores/connect).
// Reads CONNECT_SHOP_DOMAIN / CONNECT_CLIENT_ID / CONNECT_CLIENT_SECRET, falling back
// to the Part 2 variable names so the backend's .env can be reused directly:
//   node --env-file=.env --env-file=../backend/.env scripts/connect-store.js
const env = process.env;
const shopDomain = env.CONNECT_SHOP_DOMAIN || env.SHOPIFY_STORE_DOMAIN;
const clientId = env.CONNECT_CLIENT_ID || env.SHOPIFY_CLIENT_ID;
const clientSecret = env.CONNECT_CLIENT_SECRET || env.SHOPIFY_CLIENT_SECRET;
const adminKey = env.DASHBOARD_USERS.split(';')
  .map((u) => u.split(':'))
  .find(([, , scopes]) => scopes?.split('|').includes('*'))?.[1];

const port = env.AUDIT_PORT || 3001;
const res = await fetch(`http://localhost:${port}/api/stores/connect`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminKey}` },
  body: JSON.stringify({ shopDomain, clientId, clientSecret }),
});
console.log(res.status, JSON.stringify(await res.json(), null, 2));
