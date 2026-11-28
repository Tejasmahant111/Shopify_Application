// One error class for everything the API returns to clients.
// `status` becomes the HTTP status code; `code` is a stable machine-readable string.

export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) => new AppError(400, 'BAD_REQUEST', message, details);
export const notFound = (message) => new AppError(404, 'NOT_FOUND', message);
export const conflict = (message, details) => new AppError(409, 'CONFLICT', message, details);
export const unprocessable = (message, details) => new AppError(422, 'VALIDATION_FAILED', message, details);
export const upstreamError = (message, details) => new AppError(502, 'SHOPIFY_ERROR', message, details);
export const upstreamUnavailable = (message, details) => new AppError(503, 'SHOPIFY_UNAVAILABLE', message, details);
