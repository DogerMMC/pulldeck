import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import type { HealthCheck } from '@pulldeck/shared';

export interface HealthcheckContext {
  /** Host-side port the container's `containerPort` is published on. */
  hostPort: number;
  containerPort: number;
  /** Container id/name, used for the `command` probe type. */
  containerId?: string;
  /** Host to probe; defaults to 127.0.0.1 (override for Docker-on-Docker / remote daemons). */
  probeHost?: string;
  /** Runs a command inside the container (used when type=command). */
  execCommand?: (containerId: string, command: string) => Promise<{ exitCode: number | null; output: string }>;
}

export interface HealthcheckOutcome {
  ok: boolean;
  attempts: number;
  httpStatus?: number;
  message: string;
  durationMs: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function probeTcp(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function probeHttp(
  host: string,
  port: number,
  path: string,
  timeoutMs: number,
  secure: boolean,
): Promise<{ reachable: boolean; status?: number; error?: string }> {
  return new Promise((resolve) => {
    const request = (secure ? https : http).request(
      {
        host,
        port,
        path: path.startsWith('/') ? path : `/${path}`,
        method: 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: false,
      },
      (response) => {
        response.resume();
        response.once('end', () => resolve({ reachable: true, status: response.statusCode ?? 0 }));
      },
    );
    request.once('timeout', () => {
      request.destroy();
      resolve({ reachable: false, error: 'timeout' });
    });
    request.once('error', (error) => resolve({ reachable: false, error: error.message }));
    request.end();
  });
}

/**
 * Health gate: a new container must pass its probe before traffic is switched over.
 * Supports http / tcp / command / none. Retries are bounded by `retries`.
 */
export async function runHealthcheck(
  config: HealthCheck,
  context: HealthcheckContext,
  options: { log?: (message: string) => void } = {},
): Promise<HealthcheckOutcome> {
  const startedAt = Date.now();
  if (config.type === 'none') {
    return { ok: true, attempts: 0, message: 'healthcheck disabled', durationMs: 0 };
  }
  const log = options.log ?? (() => undefined);
  if (config.startPeriodMs > 0) {
    log(`healthcheck: waiting start period ${config.startPeriodMs}ms`);
    await sleep(config.startPeriodMs);
  }
  const host = context.probeHost ?? '127.0.0.1';
  const port = config.port ?? context.containerPort;
  let attempts = 0;
  let lastMessage = 'not started';
  let lastHttpStatus: number | undefined;

  for (attempts = 1; attempts <= config.retries; attempts += 1) {
    if (config.type === 'http') {
      const result = await probeHttp(host, context.hostPort, config.path, config.timeoutMs, false);
      lastHttpStatus = result.status;
      if (result.reachable && result.status !== undefined) {
        if (result.status >= config.expectStatusMin && result.status <= config.expectStatusMax) {
          return {
            ok: true,
            attempts,
            httpStatus: result.status,
            message: `HTTP ${result.status} on ${config.path}`,
            durationMs: Date.now() - startedAt,
          };
        }
        lastMessage = `HTTP ${result.status} (expected ${config.expectStatusMin}-${config.expectStatusMax})`;
      } else {
        lastMessage = result.error ?? 'unreachable';
      }
    } else if (config.type === 'tcp') {
      const ok = await probeTcp(host, context.hostPort, config.timeoutMs);
      lastMessage = ok ? 'tcp port open' : `tcp port ${context.hostPort} closed`;
      if (ok) {
        return { ok: true, attempts, message: lastMessage, durationMs: Date.now() - startedAt };
      }
    } else if (config.type === 'command') {
      if (!config.command || !context.containerId || !context.execCommand) {
        lastMessage = 'command healthcheck requires a command and a container';
      } else {
        const result = await context.execCommand(context.containerId, config.command);
        if (result.exitCode === 0) {
          return {
            ok: true,
            attempts,
            message: `command exited 0`,
            durationMs: Date.now() - startedAt,
          };
        }
        lastMessage = `command exited ${result.exitCode}: ${result.output.slice(-200)}`;
      }
    }
    if (attempts < config.retries) {
      log(`healthcheck attempt ${attempts}/${config.retries} failed (${lastMessage}); retrying in ${config.intervalMs}ms`);
      await sleep(config.intervalMs);
    }
  }

  void port;
  return {
    ok: false,
    attempts: config.retries,
    ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
    message: lastMessage,
    durationMs: Date.now() - startedAt,
  };
}
