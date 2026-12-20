import { logger } from './logger.js';

const log = logger.withTag('run');

/**
 * Graceful Ctrl+C for long-running commands: the first signal makes running and future
 * model calls fail with RunStoppedError so the command can save its state; the second
 * one exits immediately.
 */
export class RunStoppedError extends Error {
  constructor() {
    super('Stopped by user');
    this.name = 'RunStoppedError';
  }
}

let stopped = false;
const waiting = new Set<() => void>();

export function requestStop(): void {
  stopped = true;
  for (const reject of [...waiting]) reject();
}

export function throwIfStopped(): void {
  if (stopped) throw new RunStoppedError();
}

/**
 * Resolves like `promise`, but rejects with RunStoppedError as soon as a stop is requested.
 */
export function orStopped<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onStop = () => {
      waiting.delete(onStop);
      reject(new RunStoppedError());
    };
    promise.then(resolve, reject).finally(() => waiting.delete(onStop));
    if (stopped) onStop();
    else waiting.add(onStop);
  });
}

/**
 * Runs `fn` with graceful SIGINT/SIGTERM handling.
 */
export async function withStopSignals<T>(fn: () => Promise<T>): Promise<T> {
  stopped = false;
  const onSignal = () => {
    if (stopped) {
      log.error('Forced exit. Unsaved progress of this run is lost.');
      process.exit(130);
    }
    log.info('Stopping and saving progress... (press Ctrl+C again to force exit)');
    requestStop();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    return await fn();
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stopped = false;
  }
}
