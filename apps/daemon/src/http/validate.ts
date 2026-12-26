import { zValidator } from '@hono/zod-validator';
import type { Context } from 'hono';
import type { ZodError, ZodSchema } from 'zod';
import { flattenIssues } from '@pulldeck/shared';

type ValidationTarget = 'json' | 'form' | 'query' | 'param' | 'header' | 'cookie';

/**
 * zValidator with the unified error contract:
 * invalid input → 422 `{ error, code: 'validation_failed', details: [{ path, message }], requestId }`.
 */
export function validate<T extends ZodSchema>(target: ValidationTarget, schema: T) {
  return zValidator(target, schema, (result, c: Context) => {
    if (!result.success) {
      const requestId = (c.get('requestId' as never) as string | undefined) ?? 'unknown';
      return c.json(
        {
          error: 'validation failed',
          code: 'validation_failed',
          details: flattenIssues(result.error as ZodError),
          requestId,
        },
        422,
      );
    }
    return undefined;
  });
}
