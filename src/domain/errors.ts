/**
 * M1: One consistent error format across the entire API.
 * Shape:
 * {
 *   "error": {
 *     "code": "ORDER_NOT_FOUND",
 *     "message": "Order ord_123 not found",
 *     "details": { ... },
 *     "request_id": "req-..."
 *   }
 * }
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  unauthorized: (message = 'Authentication required') =>
    new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'Insufficient permissions') =>
    new AppError(403, 'FORBIDDEN', message),
  notFound: (resource: string, id?: string) =>
    new AppError(404, 'NOT_FOUND', id ? `${resource} '${id}' not found` : `${resource} not found`),
  badRequest: (message: string, details?: unknown) =>
    new AppError(400, 'BAD_REQUEST', message, details),
  validation: (message: string, details?: unknown) =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
  conflict: (code: string, message: string, details?: unknown) =>
    new AppError(409, code, message, details),
  invalidTransition: (from: string, to: string, reason?: string) =>
    new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      reason ?? `Illegal order transition from ${from} to ${to}`,
      { from, to }
    ),
  gone: (code: string, message: string, details?: unknown) =>
    new AppError(410, code, message, details),
  tooManyRequests: (retryAfterSeconds: number) =>
    new AppError(429, 'RATE_LIMITED', 'Too many requests. Please slow down.', {
      retry_after_seconds: retryAfterSeconds,
    }),
};

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id?: string;
  };
}

export function formatError(
  code: string,
  message: string,
  requestId?: string,
  details?: unknown
): ErrorEnvelope {
  const payload: ErrorEnvelope = {
    error: {
      code,
      message,
    },
  };
  if (details !== undefined) {
    payload.error.details = details;
  }
  if (requestId) {
    payload.error.request_id = requestId;
  }
  return payload;
}
