import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLogTime, logger, setVerbosity } from '../utils/logger.js';

describe('logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('formats local time with padding', () => {
    expect(formatLogTime(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02 03:04:05');
  });

  it('prints time, level, tag and message to stderr', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = logger.withTag('sync');

    log.info('100%d done');
    log.warn('careful');
    log.error('Failed:', 'boom');

    const line = (text: string) => [expect.stringMatching(new RegExp(String.raw`^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ${text}$`))];
    expect(err.mock.calls).toEqual([
      line('INFO  \\[sync\\] 100%d done'), line('WARN  \\[sync\\] careful'), line('ERROR \\[sync\\] Failed: boom'),
    ]);
    expect(out).not.toHaveBeenCalled();
  });

  it('prints debug and trace lines depending on the verbosity', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = logger.withTag('model');
    const printed = (level: number) => {
      err.mockClear();
      setVerbosity(level);
      log.debug('request');
      log.trace('prompt');
      return err.mock.calls.map(([line]) => String(line).replace(/^\S+ \S+ /, ''));
    };
    try {
      expect(printed(0)).toEqual([]);
      expect(printed(1)).toEqual(['DEBUG [model] request']);
      expect(printed(2)).toEqual(['DEBUG [model] request', 'TRACE [model] prompt']);
    } finally {
      setVerbosity(0);
    }
  });
});
