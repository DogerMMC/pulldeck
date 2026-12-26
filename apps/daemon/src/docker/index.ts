import path from 'node:path';
import type { Logger } from 'pino';
import type { DaemonEnv } from '../config/env.js';
import { DockerodeRuntime } from './real.js';
import { SimulatedDockerRuntime } from './simulated.js';
import type { DockerRuntime } from './types.js';

export * from './types.js';

export interface DockerEndpoint {
  socketPath?: string;
  host?: string;
  port?: number;
}

/**
 * Resolve the Docker endpoint from env:
 *  - `PULLDECK_DOCKER_HOST=tcp://127.0.0.1:2375` → TCP
 *  - `PULLDECK_DOCKER_HOST=unix:///var/run/docker.sock` or `PULLDECK_DOCKER_SOCKET` → socket
 *  - otherwise the platform default socket.
 */
export function resolveDockerEndpoint(env: Pick<DaemonEnv, 'dockerSocket' | 'dockerHost'>): DockerEndpoint {
  const raw = env.dockerHost ?? env.dockerSocket;
  if (raw) {
    if (raw.startsWith('tcp://')) {
      const url = new URL(raw);
      return { host: url.hostname, port: Number(url.port || 2375) };
    }
    if (raw.startsWith('unix://')) return { socketPath: raw.slice('unix://'.length) };
    if (raw.startsWith('npipe://')) return { socketPath: raw.slice('npipe://'.length) };
    return { socketPath: raw };
  }
  return {
    socketPath: process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock',
  };
}

/**
 * Pick the runtime driver:
 *  - `docker` (default / auto): real Docker engine. If it is unreachable the daemon
 *    fails loudly — container operations are never faked silently.
 *  - `simulated`: in-memory stand-in, only for unit tests / offline UI work.
 */
export async function createDockerRuntime(
  env: Pick<DaemonEnv, 'dockerMode' | 'dockerSocket' | 'dockerHost' | 'dataDir'>,
  logger: Logger,
): Promise<DockerRuntime> {
  if (env.dockerMode === 'simulated') {
    logger.warn('PULLDECK_DOCKER_MODE=simulated — container operations are simulated, not real');
    return new SimulatedDockerRuntime(path.join(env.dataDir, 'simulated-docker.json'), logger);
  }

  const endpoint = resolveDockerEndpoint(env);
  const real = new DockerodeRuntime(endpoint, logger);
  const reachable = await real.ping();
  if (!reachable) {
    const where = endpoint.host ? `tcp://${endpoint.host}:${endpoint.port ?? 2375}` : endpoint.socketPath;
    throw new Error(
      `Docker engine is not reachable at ${where}. Start Docker (or point PULLDECK_DOCKER_HOST at it), ` +
        'or set PULLDECK_DOCKER_MODE=simulated for offline UI work.',
    );
  }
  logger.info({ endpoint: endpoint.host ? `tcp://${endpoint.host}:${endpoint.port ?? 2375}` : endpoint.socketPath }, 'connected to Docker engine');
  return real;
}
