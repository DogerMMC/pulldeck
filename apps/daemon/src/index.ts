#!/usr/bin/env node
import { createContext, startContext } from './context.js';
import { startServer } from './server.js';

/**
 * Daemon entrypoint.
 * Graceful shutdown: SIGTERM/SIGINT → stop timers → drain deployments → close server → close SQLite.
 * Designed to be supervised by systemd (`Restart=always`).
 */
async function main(): Promise<void> {
  const context = await createContext();
  const boot = await startContext(context);
  const running = await startServer(context);
  context.logger.info(
    { version: context.env.version, url: running.url, recovered: boot.recovered, adminCreated: boot.adminCreated },
    'PullDeck daemon started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    context.logger.info({ signal }, 'shutdown requested');
    const forceTimer = setTimeout(() => {
      context.logger.error('shutdown timed out; exiting hard');
      process.exit(1);
    }, 20_000);
    forceTimer.unref?.();
    try {
      await running.close();
      await context.shutdown();
    } catch (error) {
      context.logger.error({ err: error }, 'error during shutdown');
      process.exitCode = 1;
    } finally {
      clearTimeout(forceTimer);
      process.exit(exitCode);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGHUP', () => {
    context.logger.info('SIGHUP received — reloading hot settings');
    context.settings.reload();
  });
  process.on('unhandledRejection', (reason) => {
    context.logger.error({ err: reason }, 'unhandled rejection');
  });
  process.on('uncaughtException', (error) => {
    context.logger.error({ err: error }, 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });
}

main().catch((error) => {
  console.error('PullDeck daemon failed to start:', error);
  process.exit(1);
});
