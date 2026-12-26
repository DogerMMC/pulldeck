import { z } from 'zod';

/** Opaque record id (uuid/slug). */
export const Id = z.string().min(1).max(96);
export type Id = z.infer<typeof Id>;

/** ISO-8601 timestamp, always emitted as UTC with `Z`. */
export const Timestamp = z.string().min(1);
export type Timestamp = z.infer<typeof Timestamp>;

export const PaginationQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(20),
});
export type PaginationQuery = z.infer<typeof PaginationQuery>;

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** Stable, machine-readable error codes shared by REST + WS. */
export const ErrorCode = z.enum([
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'unsupported',
  'unavailable',
  'timeout',
  'internal_error',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  unsupported: 501,
  unavailable: 503,
  timeout: 504,
  internal_error: 500,
};

/** Unified error envelope: `{ error, code }` (+ optional details/requestId). */
export const ApiErrorBody = z.object({
  error: z.string(),
  code: ErrorCode,
  details: z.unknown().optional(),
  requestId: z.string().optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/** Unified success envelope for command endpoints that return nothing meaningful. */
export const AckResponse = z.object({ ok: z.literal(true), message: z.string().optional() });
export type AckResponse = z.infer<typeof AckResponse>;

export const DeleteResponse = z.object({ ok: z.literal(true), id: Id });
export type DeleteResponse = z.infer<typeof DeleteResponse>;

export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.string(),
  time: Timestamp,
  uptimeSeconds: z.number(),
  docker: z.object({
    mode: z.enum(['docker', 'simulated']),
    available: z.boolean(),
  }),
  caddy: z.object({ mode: z.enum(['managed', 'dry-run']), available: z.boolean() }),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/** Normalise zod errors into the unified error body. */
export function flattenIssues(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}
