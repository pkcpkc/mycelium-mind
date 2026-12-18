import { describe, it, expect, vi, afterEach } from 'vitest';
import { APIConnectionTimeoutError } from 'openai';
import { callAgenticModel, getOpenAI, isNonRecoverableError } from '../utils/openai-api.js';
import { config } from '../utils/config.js';

const client = getOpenAI(config.baseModelApiUrl, config.baseModelApiKey, 'BASE_MODEL_API_URL');
const reply = (content: string | null) => ({ choices: [{ message: { content } }] }) as any;
const ask = () => callAgenticModel([{ role: 'user', content: 'hi' }]);

describe('model call retries', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries empty responses, rate limits and server errors', async () => {
    const create = vi.spyOn(client.chat.completions, 'create')
      .mockResolvedValueOnce(reply(null))
      .mockResolvedValueOnce(reply(''))
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
      .mockRejectedValueOnce(Object.assign(new Error('bad gateway'), { status: 502 }))
      .mockResolvedValueOnce(reply('ok'));
    expect(await ask()).toBe('ok');
    expect(create).toHaveBeenCalledTimes(5);
  });

  it('gives up after max_retries', async () => {
    const create = vi.spyOn(client.chat.completions, 'create').mockResolvedValue(reply(''));
    await expect(ask()).rejects.toThrow('empty message content');
    expect(create).toHaveBeenCalledTimes(config.modelMaxRetries + 1);
  });

  it('retries timeouts at most twice', async () => {
    const create = vi.spyOn(client.chat.completions, 'create').mockRejectedValue(new APIConnectionTimeoutError());
    await expect(ask()).rejects.toThrow('timed out');
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('does not retry client errors', async () => {
    const create = vi.spyOn(client.chat.completions, 'create')
      .mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }));
    await expect(ask()).rejects.toThrow('bad request');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not mistake digits in an error message for HTTP 401', () => {
    expect(isNonRecoverableError({ status: 500, message: 'Unterminated string (char 401)' })).toBe(false);
    expect(isNonRecoverableError(new Error('Unterminated string (char 4012)'))).toBe(false);
    expect(isNonRecoverableError(new Error('401 status code'))).toBe(true);
  });
});
