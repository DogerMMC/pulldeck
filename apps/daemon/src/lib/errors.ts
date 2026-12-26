import { HTTP_STATUS_BY_CODE, type ErrorCode } from '@pulldeck/shared';

/** HTTP-mapped error carrying the shared `{ error, code }` contract. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status ?? HTTP_STATUS_BY_CODE[code];
    if (details !== undefined) this.details = details;
  }

  toJSON(): { error: string; code: ErrorCode; details?: unknown } {
    return this.details === undefined
      ? { error: this.message, code: this.code }
      : { error: this.message, code: this.code, details: this.details };
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new ApiError('bad_request', message, details);
export const validationFailed = (message: string, details?: unknown) =>
  new ApiError('validation_failed', message, details);
export const unauthorized = (message = 'authentication required') =>
  new ApiError('unauthorized', message);
export const forbidden = (message = 'not allowed') => new ApiError('forbidden', message);
export const notFound = (entity: string, id?: string) =>
  new ApiError('not_found', id ? `${entity} ${id} not found` : `${entity} not found`);
export const conflict = (message: string, details?: unknown) => new ApiError('conflict', message, details);
export const unavailable = (message: string, details?: unknown) =>
  new ApiError('unavailable', message, details);
export const unsupported = (message: string) => new ApiError('unsupported', message);
export const timeout = (message: string) => new ApiError('timeout', message);
export const internal = (message = 'internal error', details?: unknown) =>
  new ApiError('internal_error', message, details);

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}
