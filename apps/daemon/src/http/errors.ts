import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Logger } from 'pino';
import type { AppContext } from '../context.js';
import { ApiError, isApiError } from '../lib/errors.js';
import { flattenIssues } from '@pulldeck/shared';
import type { ZodError } from 'zod';

/** Unified error envelope: `{ error, code, details?, requestId }`. */
export function errorResponse(error: unknown, requestId: string, logger: Logger): { body: Record<string, unknown>; status: number } {
  if (isApiError(error)) {
    return {
      status: error.status,
      body: { ...error.toJSON(), requestId },
    };
  }
  if (isZodError(error)) {
    return {
      status: 422,
      body: {
        error: 'validation failed',
        code: 'validation_failed',
        details: flattenIssues(error),
        requestId,
      },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  logger.error({ err: error, requestId }, 'unhandled error');
  return {
    status: 500,
    body: { error: message || 'internal error', code: 'internal_error', requestId },
  };
}

function isZodError(error: unknown): error is ZodError {
  return Boolean(error && typeof error === 'object' && 'issues' in error && Array.isArray((error as ZodError).issues));
}

export function handleError(context: AppContext) {
  return (error: Error, c: Context) => {
    const requestId = c.get('requestId') as string | undefined ?? 'unknown';
    const { body, status } = errorResponse(error, requestId, context.logger);
    return c.json(body, status as ContentfulStatusCode);
  };
}

/** 404 for unknown API routes — keeps the `{ error, code }` contract. */
export function apiNotFound(c: Context) {
  const error = new ApiError('not_found', `route not found: ${c.req.method} ${c.req.path}`);
  return c.json({ ...error.toJSON(), requestId: c.get('requestId') ?? 'unknown' }, error.status as ContentfulStatusCode);
}
