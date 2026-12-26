import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import type { WSContext, WSEvents } from 'hono/ws';
import { wsFrame, type ExecClientMessage } from '@pulldeck/shared';
import type { AppContext } from '../context.js';
import { extractToken } from '../http/auth-middleware.js';
import type { ExecHandle } from '../docker/types.js';
import type { Principal } from '../services/auth.js';

interface ConnectionState {
  clientId: string;
  principal: Principal;
  cleanups: Array<() => void>;
  logFilter?: { containerId?: string; appIds?: Set<string> };
  exec?: ExecHandle;
}

const STATE_KEY = '__pulldeckState';

function stateOf(ws: WSContext): ConnectionState | undefined {
  return (ws as unknown as Record<string, ConnectionState | undefined>)[STATE_KEY];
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

function authFromContext(context: AppContext, c: Context): Principal | undefined {
  try {
    const token = extractToken(c.req.header('authorization'), c.req.query('token'));
    return context.auth.authenticate(token);
  } catch {
    return undefined;
  }
}

/** Rejected upgrade: handshake succeeds, then an error frame + close code. */
function rejected(code: string, message: string, closeCode: number): WSEvents {
  return {
    onOpen: (_event, ws) => {
      send(ws, 'error', { error: message, code });
      ws.close(closeCode, code);
    },
  };
}

const release = (_event: unknown, ws: WSContext): void => {
  const state = stateOf(ws);
  if (!state) return;
  for (const cleanup of state.cleanups.splice(0)) cleanup();
  state.exec?.close();
  (ws as unknown as Record<string, unknown>)[STATE_KEY] = undefined;
};

/**
 * WebSocket handlers. Each factory runs during the upgrade request with the Hono
 * context, so auth (`?token=` or Authorization header) and path params are verified
 * before a connection is accepted.
 *
 *   /ws/logs?containerId=   → live container log stream (or ?appId= for all containers of an app)
 *   /ws/metrics             → host + container metrics snapshots
 *   /ws/deploy/:id          → deployment state transitions + logs
 *   /ws/exec?containerId=   → interactive exec terminal
 *   /ws/events              → unified events (alerts, deploy events)
 */
export function createWsHandlers(context: AppContext) {
  const init = (c: Context, channel: string, requireWrite = false): ConnectionState | undefined => {
    const principal = authFromContext(context, c);
    if (!principal) return undefined;
    if (requireWrite && !principal.canWrite) return undefined;
    return { clientId: randomUUID(), principal, cleanups: [] };
  };

  const hello = (ws: WSContext, state: ConnectionState, channel: string): void => {
    (ws as unknown as Record<string, unknown>)[STATE_KEY] = state;
    send(ws, 'hello', { clientId: state.clientId, serverTime: new Date().toISOString(), channel });
  };

  // ------------------------------------------------------------------ /ws/logs

  const logs = (c: Context): WSEvents => {
    const state = init(c, 'logs');
    if (!state) return rejected('unauthorized', 'authentication required', 4401);

    const startSubscription = (ws: WSContext, containerId?: string, appId?: string): void => {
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
      const attach = (id: string) => {
        void context.containers
          .logs(id, { tail: 100 })
          .then((entries) => {
            for (const entry of entries) send(ws, 'log', entry);
          })
          .catch(() => undefined);
        context.containers.ensureLogFollower(id);
      };
      if (containerId) {
        attach(containerId);
      } else if (appId) {
        void context.containers
          .list({ all: true, appId })
          .then((containers) => {
            for (const container of containers) {
              appIds.add(container.id);
              attach(container.id);
            }
          })
          .catch(() => undefined);
      }
      send(ws, 'subscribed', { containerId, appId });
    };

    return {
      onOpen: (_event, ws) => {
        hello(ws, state, 'logs');
        startSubscription(ws, c.req.query('containerId'), c.req.query('appId'));
      },
      onMessage: (event, ws) => {
        const message = parseClientMessage(event.data);
        if (!message) return;
        if (message.type === 'ping') {
          send(ws, 'pong', {});
        } else if (message.type === 'subscribe') {
          const data = (message.data ?? {}) as { containerId?: string; appId?: string };
          startSubscription(ws, data.containerId, data.appId);
        } else if (message.type === 'unsubscribe') {
          startSubscription(ws);
        }
      },
      onClose: release,
      onError: release,
    };
  };

  // ------------------------------------------------------------------ /ws/metrics

  const metrics = (c: Context): WSEvents => {
    const state = init(c, 'metrics');
    if (!state) return rejected('unauthorized', 'authentication required', 4401);
    return {
      onOpen: (_event, ws) => {
        hello(ws, state, 'metrics');
        state.cleanups.push(
          context.bus.subscribeEvents((busEvent) => {
            if (busEvent.channel === 'metrics') send(ws, busEvent.type, busEvent.data);
          }),
        );
        send(ws, 'metrics', context.metrics.latest());
      },
      onMessage: (event, ws) => {
        if (parseClientMessage(event.data)?.type === 'ping') send(ws, 'pong', {});
      },
      onClose: release,
      onError: release,
    };
  };

  // ------------------------------------------------------------------ /ws/deploy/:id

  const deploy = (c: Context): WSEvents => {
    const state = init(c, 'deploy');
    if (!state) return rejected('unauthorized', 'authentication required', 4401);
    const deploymentId = c.req.param('id') ?? '';
    const deployment = context.repos.deployments.findById(deploymentId);
    if (!deployment) return rejected('not_found', 'deployment not found', 4404);
    return {
      onOpen: (_event, ws) => {
        hello(ws, state, 'deploy');
        // Replay existing logs and the current state for late subscribers.
        for (const log of context.repos.deployments.logs(deploymentId)) {
          send(ws, 'deploy', { deploymentId, state: deployment.state, log });
        }
        send(ws, 'deploy', { deploymentId, state: deployment.state, deployment });
        state.cleanups.push(context.bus.subscribeDeploy(deploymentId, (payload) => send(ws, 'deploy', payload)));
      },
      onMessage: (event, ws) => {
        if (parseClientMessage(event.data)?.type === 'ping') send(ws, 'pong', {});
      },
      onClose: release,
      onError: release,
    };
  };

  // ------------------------------------------------------------------ /ws/events

  const events = (c: Context): WSEvents => {
    const state = init(c, 'events');
    if (!state) return rejected('unauthorized', 'authentication required', 4401);
    return {
      onOpen: (_event, ws) => {
        hello(ws, state, 'events');
        state.cleanups.push(
          context.bus.subscribeEvents((busEvent) => {
            if (busEvent.channel === 'events' || busEvent.type === 'alert') send(ws, busEvent.type, busEvent.data);
          }),
        );
      },
      onMessage: (event, ws) => {
        if (parseClientMessage(event.data)?.type === 'ping') send(ws, 'pong', {});
      },
      onClose: release,
      onError: release,
    };
  };

  // ------------------------------------------------------------------ /ws/exec

  const exec = (c: Context): WSEvents => {
    const principal = authFromContext(context, c);
    if (!principal) return rejected('unauthorized', 'authentication required', 4401);
    if (!principal.canWrite) return rejected('forbidden', 'role does not allow exec', 4403);
    const state: ConnectionState = { clientId: randomUUID(), principal, cleanups: [] };
    const containerId = c.req.query('containerId') ?? '';
    const command = c.req.query('cmd') ?? '/bin/sh';
    const cols = Number(c.req.query('cols') ?? 120);
    const rows = Number(c.req.query('rows') ?? 30);
    return {
      onOpen: (_event, ws) => {
        hello(ws, state, 'exec');
        context.containers
          .openExec(containerId, command, Number.isFinite(cols) ? cols : 120, Number.isFinite(rows) ? rows : 30)
          .then((handle) => {
            if (stateOf(ws) !== state) {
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
        const handle = stateOf(ws)?.exec;
        const message = parseClientMessage(event.data) as ExecClientMessage | undefined;
        if (!message || !handle) return;
        if (message.type === 'input' && message.data !== undefined) handle.write(message.data);
        else if (message.type === 'resize' && message.cols && message.rows) handle.resize(message.cols, message.rows);
        else if (message.type === 'close') handle.close();
      },
      onClose: release,
      onError: release,
    };
  };

  return { logs, metrics, deploy, events, exec };
}
