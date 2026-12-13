import { Logger } from '@nestjs/common';
import type { RunControl } from './run-control';

/** The slice of `process` the handler listens on */
interface SignalSource {
  on(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
}

interface Options {
  signals?: SignalSource;
  exit?: (code: number) => void;
}

/**
 * Shuts the API down on SIGTERM/SIGINT without dropping the agent runs in
 * progress: drain them first (no new run is taken, the rest finish or are
 * interrupted and saved), then `app.close()` runs the Nest destroy hooks and
 * closes the servers.
 *
 * This is used instead of `app.enableShutdownHooks()` on purpose: Nest would
 * call `close()` on the signal at once and run the destroy hooks module by
 * module, tearing down the worker streams and subscriptions the runs still
 * use before `RedisRunControl` got to wait for them. A second signal while it
 * waits forces the exit.
 */
export function registerGracefulShutdown(
  app: { close(): Promise<void> },
  runControl: Pick<RunControl, 'drain'>,
  { signals = process, exit = (code) => process.exit(code) }: Options = {},
): void {
  const logger = new Logger('GracefulShutdown');
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    logger.log(`${signal} received: draining agent runs before closing`);
    let code = 0;
    try {
      await runControl.drain();
    } catch (error) {
      code = 1;
      logger.error(`Drain failed: ${String(error)}`);
    }
    try {
      await app.close();
    } catch (error) {
      code = 1;
      logger.error(`Close failed: ${String(error)}`);
    }
    exit(code);
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    signals.on(signal, () => {
      if (shuttingDown) {
        logger.warn(`${signal} again: forcing the exit`);
        exit(1);
        return;
      }
      shuttingDown = true;
      void shutdown(signal);
    });
  }
}
