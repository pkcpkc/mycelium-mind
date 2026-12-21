/**
 * Executes items with a bounded concurrency pool.
 *
 * @param concurrency Maximum number of tasks to run concurrently.
 * @param items Items to process.
 * @param taskFn Task function returning a Promise.
 * @returns Array of resolved results matching the input items order.
 */
export async function asyncPool<T, R>(
  concurrency: number,
  items: T[],
  taskFn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, concurrency);
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  let abortError: any = null;

  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (abortError) break;
      const index = nextIndex++;
      try {
        results[index] = await taskFn(items[index], index);
      } catch (err) {
        abortError ??= err;
      }
    }
  };

  const poolSize = Math.min(limit, items.length);
  const workers = Array.from({ length: poolSize }, () => worker());
  // Let running tasks settle before reporting a failure, so callers can save a consistent state
  await Promise.allSettled(workers);
  if (abortError) throw abortError;

  return results;
}

/** Creates a function that runs tasks as soon as fewer than `limit` of them are running, across all callers. */
export function createLimiter(): <T>(limit: number, task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (limit, task) => {
    while (active >= Math.max(1, limit)) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
