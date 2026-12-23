import { ConsoleLogger } from '@nestjs/common';

/**
 * Contexts Nest logs under while it boots: one line per module, controller,
 * route and gateway.
 */
const FRAMEWORK_CONTEXTS = new Set([
  'NestFactory',
  'InstanceLoader',
  'RoutesResolver',
  'RouterExplorer',
  'NestApplication',
  'NestMicroservice',
  'WebSocketsController',
]);

/**
 * Console logger without the framework's startup chatter: only what the
 * application logs itself shows up. Warnings and errors always do.
 */
export class AppLogger extends ConsoleLogger {
  log(message: unknown, ...rest: unknown[]): void {
    if (!isFramework(rest)) super.log(message, ...rest);
  }

  verbose(message: unknown, ...rest: unknown[]): void {
    if (!isFramework(rest)) super.verbose(message, ...rest);
  }
}

/** Nest's `Logger` passes its context as the last argument. */
function isFramework(rest: unknown[]): boolean {
  const context = rest.at(-1);
  return typeof context === 'string' && FRAMEWORK_CONTEXTS.has(context);
}
