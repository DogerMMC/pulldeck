import pino, { type Logger } from 'pino';
import path from 'node:path';
import fs from 'node:fs';
import type { LogLevelName } from '../config/env.js';

export interface LoggerOptions {
  level: LogLevelName;
  dir?: string;
  retainDays?: number;
  maxSize?: string;
  /** Pretty single-line output for dev; defaults to JSON. */
  silent?: boolean;
}

/**
 * pino + pino-roll: daily rotation, 7-day retention (limit.count), 10MB cap per file.
 * Rotation is applied through pino's transport worker so the main thread stays light.
 */
export function createLogger(options: LoggerOptions): Logger {
  if (options.silent) return pino({ level: 'silent' });
  const base = {
    level: options.level,
    base: { service: 'pulldeck-daemon', pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  if (!options.dir) return pino(base);

  fs.mkdirSync(options.dir, { recursive: true });
  const transport = pino.transport({
    target: 'pino-roll',
    options: {
      file: path.join(options.dir, 'daemon'),
      extension: '.log',
      frequency: 'daily',
      size: options.maxSize ?? '10m',
      mkdir: true,
      limit: {
        count: options.retainDays ?? 7,
        removeOtherLogFiles: true,
      },
    },
  });
  return pino(base, transport);
}

export function childLogger(logger: Logger, bindings: Record<string, unknown>): Logger {
  return logger.child(bindings);
}
