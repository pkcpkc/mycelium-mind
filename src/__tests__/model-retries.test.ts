import { describe, it, expect, vi, afterEach } from 'vitest';
import { APIConnectionTimeoutError } from 'openai';
import { callAgenticModel, getOpenAI, isNonRecoverableError } from '../utils/openai-api.js';
import { config } from '../utils/config.js';

const client = getOpenAI(config.baseModelApiUrl, config.baseModelApiKey, 'BASE_MODEL_API_URL');
const reply = (content: string | null) => ({ choices: [{ message: { content } }] }) as any;
const cutOff = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'length' }] }) as any;
/** Replaces the model calls. The returned mock gives the answer of each call. */
const mockCreate = (headers: Record<string, string> = {}) => {
  const answer = vi.fn<() => Promise<any>>();
  vi.spyOn(client.chat.completions, 'create').mockImplementation((() => ({
    withResponse: async () => ({ data: await answer(), response: new Response(null, { headers }) }),
  })) as any);
  return answer;
};
const ask = () => callAgenticModel([{ role: 'user', content: 'hi' }]);

describe('model call retries', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries empty responses, rate limits and server errors', async () => {
    const create = mockCreate()
      .mockResolvedValueOnce(reply(null))
      .mockResolvedValueOnce(reply(''))
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
      .mockRejectedValueOnce(Object.assign(new Error('bad gateway'), { status: 502 }))
      .mockResolvedValueOnce(reply('ok'));
    expect(await ask()).toBe('ok');
    expect(create).toHaveBeenCalledTimes(5);
  });

  it('gives up after max_retries', async () => {
    const create = mockCreate().mockResolvedValue(reply(''));
    await expect(ask()).rejects.toThrow('empty message content');
    expect(create).toHaveBeenCalledTimes(config.modelMaxRetries + 1);
  });

  it('rejects answers cut off at the token limit after one retry', async () => {
    const create = mockCreate().mockResolvedValue(cutOff('# Half a pa'));
    await expect(ask()).rejects.toThrow('cut off at the output token limit');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('leaves the retry of a cut-off answer to the caller if asked to', async () => {
    const create = mockCreate().mockResolvedValue(cutOff('# Half a pa'));
    await expect(callAgenticModel([{ role: 'user', content: 'hi' }], { retryTruncated: false }))
      .rejects.toMatchObject({ truncated: true, words: 4 });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('uses the retry when only the first answer was cut off', async () => {
    mockCreate()
      .mockResolvedValueOnce(cutOff('# Half a pa'))
      .mockResolvedValueOnce(reply('# Whole page'));
    expect(await ask()).toBe('# Whole page');
  });

  it('retries timeouts at most twice', async () => {
    const create = mockCreate().mockRejectedValue(new APIConnectionTimeoutError());
    await expect(ask()).rejects.toThrow('timed out');
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('does not retry client errors', async () => {
    const create = mockCreate()
      .mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }));
    await expect(ask()).rejects.toThrow('bad request');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('logs slow answers with the server that gave them', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const now = vi.spyOn(Date, 'now');
    const start = Date.now();
    const answerAfter = (ms: number) => async () => {
      now.mockReturnValue(start + ms);
      return { ...reply('ok'), model: 'agentic', usage: { completion_tokens: 5200 } };
    };
    now.mockReturnValue(start);
    const create = mockCreate({ 'x-litellm-model-api-base': 'https://example.com/v1' });
    create.mockImplementationOnce(answerAfter(60_000));
    await ask();
    expect(warn).not.toHaveBeenCalled();
    now.mockReturnValue(start);
    create.mockImplementationOnce(answerAfter(195_000));
    await ask();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Slow answer: 195.0s from agentic at https://example.com/v1 (5200 tokens)')
    );
  });

  it('does not mistake digits in an error message for HTTP 401', () => {
    expect(isNonRecoverableError({ status: 500, message: 'Unterminated string (char 401)' })).toBe(false);
    expect(isNonRecoverableError(new Error('Unterminated string (char 4012)'))).toBe(false);
    expect(isNonRecoverableError(new Error('401 status code'))).toBe(true);
  });
});
