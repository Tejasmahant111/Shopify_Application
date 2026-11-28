// Shopify mutations report business-rule failures (e.g. "Title can't be blank")
// as `userErrors` with HTTP 200, not as GraphQL errors. This turns them into a 422.

import { unprocessable } from '../utils/errors.js';

export function assertNoUserErrors(payload, operation) {
  const errors = payload?.userErrors ?? [];
  if (errors.length) {
    throw unprocessable(`Shopify rejected ${operation}`, errors.map(({ field, message, code }) => ({ field, message, code })));
  }
  return payload;
}
