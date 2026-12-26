import { z } from 'zod';
import { Timestamp } from './common.js';

/** Every WS frame is `{ type, data }` — one envelope for all channels. */
export const WsMessage = z.object({
  type: z.string(),
  data: z.unknown(),
  ts: Timestamp.optional(),
});
export type WsMessage = z.infer<typeof WsMessage>;

export const WsChannel = z.enum(['logs', 'metrics', 'deploy', 'exec', 'events']);
export type WsChannel = z.infer<typeof WsChannel>;

export const WS_PATHS = {
  logs: '/ws/logs',
  metrics: '/ws/metrics',
  deploy: (id: string) => `/ws/deploy/${id}`,
  exec: '/ws/exec',
  events: '/ws/events',
} as const;

/** Client → server control frames. */
export const WsClientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    data: z
      .object({
        containerId: z.string().optional(),
        appId: z.string().optional(),
        tail: z.number().int().min(1).max(5000).optional(),
        metrics: z.boolean().optional(),
      })
      .default({}),
  }),
  z.object({ type: z.literal('unsubscribe'), data: z.object({ containerId: z.string().optional() }).default({}) }),
  z.object({ type: z.literal('input'), data: z.object({ data: z.string() }) }),
  z.object({ type: z.literal('resize'), data: z.object({ cols: z.number().int(), rows: z.number().int() }) }),
  z.object({ type: z.literal('close'), data: z.object({}).default({}) }),
  z.object({ type: z.literal('ping'), data: z.object({}).default({}) }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessage>;

/** Server → client frame types. */
export const WsServerType = z.enum([
  'hello',
  'log',
  'stats',
  'metrics',
  'deploy',
  'event',
  'exec:data',
  'exec:exit',
  'pong',
  'error',
  'subscribed',
]);
export type WsServerType = z.infer<typeof WsServerType>;

export interface WsHelloData {
  clientId: string;
  serverTime: string;
  channel: WsChannel;
}

export interface WsErrorData {
  error: string;
  code: string;
}

/** Minimal typed builders used by daemon + web client. */
export function wsFrame<T>(type: string, data: T): { type: string; data: T; ts: string } {
  return { type, data, ts: new Date().toISOString() };
}
