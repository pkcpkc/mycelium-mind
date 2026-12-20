import { lastLogTime, logger } from './logger.js';

const log = logger.withTag('run');

/** Time without any log line after which the running work is listed. */
export const QUIET_MS = 30_000;
const MAX_NAMES = 5;

interface Work {
  name: string;
  step: string;
  startedAt: number;
}

const running = new Set<Work>();
let timer: ReturnType<typeof setInterval> | undefined;

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function reportIfQuiet(): void {
  const now = Date.now();
  const oldest = [...running][0];
  if (!oldest || now - Math.max(lastLogTime(), oldest.startedAt) < QUIET_MS) return;
  const names = [...running]
    .slice(0, MAX_NAMES)
    .map((w) => `${w.name} (${w.step ? `${w.step}, ` : ''}${duration(now - w.startedAt)})`);
  const more = running.size > MAX_NAMES ? ` and ${running.size - MAX_NAMES} more` : '';
  log.info(`Still working on ${names.join(', ')}${more}`);
}

/**
 * Runs `fn` and lists it in a regular "Still working on ..." line while nothing else is logged, so slow
 * model calls do not look like a stuck run. `fn` can report its current step, e.g. `part 2/3`.
 */
export async function trackWork<T>(name: string, fn: (setStep: (step: string) => void) => Promise<T>): Promise<T> {
  const work: Work = { name, step: '', startedAt: Date.now() };
  running.add(work);
  if (!timer) {
    timer = setInterval(reportIfQuiet, 5_000);
    timer.unref();
  }
  try {
    return await fn((step) => { work.step = step; });
  } finally {
    running.delete(work);
    if (running.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  }
}
