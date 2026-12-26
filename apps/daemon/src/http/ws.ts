import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { WSContext, WSEvents } from 'hono/ws';
import { wsFrame, type ExecClientMessage } from '@pulldeck/shared';
import type { AppContext } from '../context.js';
import { extractToken } from '../http/auth-middleware.js';
import type { ExecHandle } from '../docker/types.js';
import type { Principal } from '../services/auth.js';

interface ConnectionState {
  clientId: string;
  principal?: Principal;
  cleanups: Array<() => void>;
  /** /ws/logs subscription filter */
  logFilter?: { containerId?: string; appIds?: Set<string> };
  /** /ws/exec handle */
  exec?: ExecHandle;
  /** /ws/deploy subscription */
  deployId?: string;
}

const STATE_KEY = '__pulldeckState';

function stateOf(ws: WSContext): ConnectionState | undefined {
  return (ws as unknown as Record<string, ConnectionState | undefined>)[STATE_KEY];
}

function queryOf(request: IncomingMessage | undefined): URLSearchParams {
  if (!request?.url) return new URLSearchParams();
  return new URL(request.url, 'http://localhost').searchParams;
}

function requestOf(event: unknown, ws: WSContext): IncomingMessage | undefined {
  const raw = (event as { request?: IncomingMessage } | undefined)?.request;
  if (raw) return raw;
  return (ws as unknown as { raw?: IncomingMessage }).raw;
}

function send(ws: WSContext, type: string, data: unknown): void {
  try {
    ws.send(JSON.stringify(wsFrame(type, data)));
  } catch {
    // socket already closed
  }
}

function parseClientMessage(data: unknown): { type: string; data?: unknown } | undefined {
  try {
    const text = typeof data === 'string' ? data : data instanceof Buffer ? data.toString('utf8') : String(data);
    const parsed = JSON.parse(text) as { type?: unknown; data?: unknown };
    if (typeof parsed.type !== 'string') return undefined;
    return { type: parsed.type, data: parsed.data };
  } catch {
    return undefined;
  }
}

/**
 * WebSocket endpoints (query `?token=` for auth, verified in onOpen):
 *   /ws/logs?containerId=   → live container log stream (or ?appId= for all containers of an app)
 *   /ws/metrics             → host + container metrics snapshots
 *   /ws/deploy/:id          → deployment state transitions + logs
 *   /ws/exec?containerId=   → interactive exec terminal
 *   /ws/events              → unified events (alerts, deploy events)
 */
export function createWsHandlers(context: AppContext) {
  const logger = context.logger;

  /** Shared open/close lifecycle with auth; returns the connection state or undefined (rejected). */
  const open = (channel: string, event: unknown, ws: WSContext, requireWrite = false): ConnectionState | undefined => {
    const request = requestOf(event, ws);
    const state: ConnectionState = { clientId: randomUUID(), cleanups: [] };
    (ws as unknown as Record<string, unknown>)[STATE_KEY] = state;
    try {
      const principal = context.auth.authenticate(extractToken(
        typeof request?.headers.authorization === 'string' ? request.headers.authorization : undefined,
        queryOf(request).get('token') ?? undefined,
      ));
      if (requireWrite && !principal.canWrite) {
        send(ws, 'error', { error: 'role does not allow this operation', code: 'forbidden' });
        ws.close(4403, 'forbidden');
        return undefined;
      }
      state.principal = principal;
    } catch {
      send(ws, 'error', { error: 'authentication required', code: 'unauthorized' });
      ws.close(4401, 'unauthorized');
      return undefined;
    }
    send(ws, 'hello', { clientId: state.clientId, serverTime: new Date().toISOString(), channel });
    return state;
  };

  const close = (_event: unknown, ws: WSContext): void => {
    const state = stateOf(ws);
    if (!state) return;
    for (const cleanup of state.cleanups.splice(0)) cleanup();
    state.exec?.close();
    (ws as unknown as Record<string, unknown>)[STATE_KEY] = undefined;
  };

  // ------------------------------------------------------------------ /ws/logs

  const startLogSubscription = (ws: WSContext, state: ConnectionState, containerId?: string, appId?: string): void => {
    for (const cleanup of state.cleanups.splice(0)) cleanup();
    if (!containerId && !appId) {
      state.logFilter = undefined;
      return;
    }
    const appIds = new Set<string>();
    state.logFilter = { ...(containerId ? { containerId } : {}), appIds };
    state.cleanups.push(
      context.bus.subscribeLogs((entry) => {
        const filter = state.logFilter;
        if (!filter) return;
        if (filter.containerId && entry.containerId !== filter.containerId) return;
        if (!filter.containerId && filter.appIds && !filter.appIds.has(entry.containerId ?? '')) return;
        send(ws, 'log', entry);
      }),
    );
    const attachContainer = (id: string) => {
      const tail = 100;
      void context.containers
        .logs(id, { tail })
        .then((entries) => {
          for (const entry of entries) send(ws, 'log', entry);
        })
        .catch(() => undefined);
      context.containers.ensureLogFollower(id);
    };
    if (containerId) {
      attachContainer(containerId);
    } else if (appId) {
      void context.containers
        .list({ all: true, appId })
        .then((containers) => {
          for (const container of containers) {
            appIds.add(container.id);
            attachContainer(container.id);
          }
        })
        .catch(() => undefined);
    }
    send(ws, 'subscribed', { containerId, appId });
  };

  const logs: WSEvents = {
    onOpen: (event, ws) => {
      const state = open('logs', event, ws);
      if (!state) return;
      const params = queryOf(requestOf(event, ws));
      startLogSubscription(ws, state, params.get('containerId') ?? undefined, params.get('appId') ?? undefined);
    },
    onMessage: (event, ws) => {
      const state = stateOf(ws);
      if (!state) return;
      const message = parseClientMessage(event.data);
      if (!message) return;
      if (message.type === 'ping') {
        send(ws, 'pong', {});
      } else if (message.type === 'subscribe') {
        const data = (message.data ?? {}) as { containerId?: string; appId?: string };
        startLogSubscription(ws, state, data.containerId, data.appId);
      } else if (message.type === 'unsubscribe') {
        startLogSubscription(ws, state);
      }
    },
    onClose: close,
    onError: close,
  };

  // ------------------------------------------------------------------ /ws/metrics

  const metrics: WSEvents = {
    onOpen: (event, ws) => {
      const state = open('metrics', event, ws);
      if (!state) return;
      state.cleanups.push(
        context.bus.subscribeEvents((busEvent) => {
          if (busEvent.channel === 'metrics') send(ws, busEvent.type, busEvent.data);
        }),
      );
      send(ws, 'metrics', context.metrics.latest());
    },
    onMessage: (event, ws) => {
      const message = parseClientMessage(event.data);
      if (message?.type === 'ping') send(ws, 'pong', {});
    },
    onClose: close,
    onError: close,
  };

  // ------------------------------------------------------------------ /ws/deploy/:id

  const deploy: WSEvents = {
    onOpen: (event, ws) => {
      const state = open('deploy', event, ws);
      if (!state) return;
      const request = requestOf(event, ws);
      const pathname = new URL(request?.url ?? '/', 'http://localhost').pathname;
      const deploymentId = decodeURIComponent(pathname.split('/').pop() ?? '');
      const deployment = context.repos.deployments.findById(deploymentId);
      if (!deployment) {
        send(ws, 'error', { error: 'deployment not found', code: 'not_found' });
        ws.close(4404, 'not found');
        return;
      }
      state.deployId = deploymentId;
      // Replay existing logs and the current state for late subscribers.
      for (const log of context.repos.deployments.logs(deploymentId)) {
        send(ws, 'deploy', { deploymentId, state: deployment.state, log });
      }
      send(ws, 'deploy', { deploymentId, state: deployment.state, deployment });
      state.cleanups.push(
        context.bus.subscribeDeploy(deploymentId, (payload) => {
          send(ws, 'deploy', payload);
        }),
      );
    },
    onMessage: (event, ws) => {
      const message = parseClientMessage(event.data);
      if (message?.type === 'ping') send(ws, 'pong', {});
    },
    onClose: close,
    onError: close,
  };

  // ------------------------------------------------------------------ /ws/events

  const events: WSEvents = {
    onOpen: (event, ws) => {
      const state = open('events', event, ws);
      if (!state) return;
      state.cleanups.push(
        context.bus.subscribeEvents((busEvent) => {
          if (busEvent.channel === 'events' || busEvent.type === 'alert') send(ws, busEvent.type, busEvent.data);
        }),
      );
    },
    onMessage: (event, ws) => {
      const message = parseClientMessage(event.data);
      if (message?.type === 'ping') send(ws, 'pong', {});
    },
    onClose: close,
    onError: close,
  };

  // ------------------------------------------------------------------ /ws/exec

  const exec: WSEvents = {
    onOpen: (event, ws) => {
      const state = open('exec', event, ws, true);
      if (!state) return;
      const params = queryOf(requestOf(event, ws));
      const containerId = params.get('containerId') ?? '';
      const command = params.get('cmd') ?? '/bin/sh';
      const cols = Number(params.get('cols') ?? 120);
      const rows = Number(params.get('rows') ?? 30);
      context.containers
        .openExec(containerId, command, Number.isFinite(cols) ? cols : 120, Number.isFinite(rows) ? rows : 30)
        .then((handle) => {
          if (stateOf(ws) !== state) {
            // Closed while the exec session was being created.
            handle.close();
            return;
          }
          state.exec = handle;
          handle.onData((chunk) => send(ws, 'exec:data', { data: chunk }));
          handle.onExit((code) => {
            send(ws, 'exec:exit', { code });
            ws.close(1000, 'process exited');
          });
        })
        .catch((error) => {
          send(ws, 'error', { error: (error as Error).message, code: 'unavailable' });
          ws.close(1011, 'exec failed');
        });
    },
    onMessage: (event, ws) => {
      const state = stateOf(ws);
      const handle = state?.exec;
      const message = parseClientMessage(event.data) as ExecClientMessage | undefined;
      if (!message || !handle) return;
      if (message.type === 'input' && message.data !== undefined) handle.write(message.data);
      else if (message.type === 'resize' && message.cols && message.rows) handle.resize(message.cols, message.rows);
      else if (message.type === 'close') handle.close();
    },
    onClose: close,
    onError: close,
  };

  void logger;
  return { logs, metrics, deploy, events, exec };
}
