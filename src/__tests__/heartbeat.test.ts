import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackWork } from '../utils/heartbeat.js';
import { logger } from '../utils/logger.js';

describe('trackWork', () => {
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((line) => { lines.push(String(line).replace(/^.*\[run\] /, '')); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lists running work while nothing is logged, and stops when it is done', async () => {
    let finish!: () => void;
    const work = trackWork('Card A', (setStep) => {
      setStep('part 1/2');
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(36_000);
    expect(lines).toEqual(['Still working on Card A (part 1/2, 30s)', 'Still working on Card A (part 1/2, 1m 0s)']);
    finish();
    await work;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(lines).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stays quiet while other lines are logged, and forgets failed work', async () => {
    let fail!: (e: Error) => void;
    const work = trackWork('Card B', () => new Promise<void>((_, reject) => { fail = reject; }));
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      logger.info('progress');
    }
    expect(lines.some((l) => l.includes('Still working'))).toBe(false);
    fail(new Error('boom'));
    await expect(work).rejects.toThrow('boom');
    expect(vi.getTimerCount()).toBe(0);
  });
});
