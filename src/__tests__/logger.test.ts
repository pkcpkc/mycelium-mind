import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLogTime, logger } from '../utils/logger.js';

describe('logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('formats local time with padding', () => {
    expect(formatLogTime(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02 03:04:05');
  });

  it('prints time, level, tag and message, with problems on stderr', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = logger.withTag('sync');

    log.info('100%d done');
    log.warn('careful');
    log.error('Failed:', 'boom');

    const time = String.raw`^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d `;
    expect(out.mock.calls).toEqual([[expect.stringMatching(new RegExp(`${time}INFO  \\[sync\\] 100%d done$`))]]);
    expect(warn.mock.calls).toEqual([[expect.stringMatching(new RegExp(`${time}WARN  \\[sync\\] careful$`))]]);
    expect(err.mock.calls).toEqual([[expect.stringMatching(new RegExp(`${time}ERROR \\[sync\\] Failed: boom$`))]]);
  });
});
