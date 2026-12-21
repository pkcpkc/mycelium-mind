import * as fs from 'fs';
import * as path from 'path';
import OpenAI, { APIConnectionTimeoutError, toFile } from 'openai';
import { config } from './config.js';
import { createFetchAgent } from './http-agent.js';
import { orStopped, RunStoppedError, throwIfStopped } from './run-stop.js';
import { elapsed, logger } from './logger.js';

const log = logger.withTag('model');

export interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Model calls that take longer than this are logged as a warning. */
const SLOW_CALL_MS = 120_000;

const _clients = new Map<string, OpenAI>();

/**
 * Validates and formats the OpenAI base URL.
 * Strictly requires the base URL (e.g. "http://localhost:8000/v1") without endpoint paths like "/chat/completions".
 */
export function validateAndFormatBaseUrl(url: string, varName: string = 'API_URL'): string {
  if (!url) {
    throw new Error(`Invalid ${varName}: URL cannot be empty. Expected an OpenAI Base URL (e.g. "http://localhost:8000/v1").`);
  }
  const trimmed = url.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    throw new Error(
      `Invalid ${varName}: "${url}". Expected an OpenAI Base URL (e.g. "http://localhost:8000/v1"), not an endpoint path ending with "/chat/completions".`
    );
  }
  return trimmed;
}

/**
 * Returns a cached OpenAI client instance for the specified API URL and key.
 */
export function getOpenAI(
  apiUrl: string = config.baseModelApiUrl,
  apiKey: string = config.baseModelApiKey,
  varName: string = 'BASE_MODEL_API_URL'
): OpenAI {
  const baseURL = validateAndFormatBaseUrl(apiUrl, varName);
  const safeApiKey = !apiKey || apiKey === 'dummy-key' ? 'dummy-key' : apiKey;
  const cacheKey = `${baseURL}:::${safeApiKey}`;

  let client = _clients.get(cacheKey);
  if (!client) {
    client = new OpenAI({
      baseURL,
      apiKey: safeApiKey,
      timeout: config.modelRequestTimeoutMs,
      maxRetries: 0, // withModelRetries handles retries
      // Lets `timeout` above apply instead of the 300 s limit of Node's fetch
      fetchOptions: { dispatcher: createFetchAgent() } as any,
    });
    _clients.set(cacheKey, client);
  }
  return client;
}

/**
 * Detects whether an API error is non-recoverable (invalid credentials, connection refused, model not found).
 */
export function isNonRecoverableError(e: any): boolean {
  if (!e) return false;
  if (e instanceof RunStoppedError) return true;
  const status = e.status || e.statusCode || e.response?.status;
  if (status === 401 || status === 403 || status === 404) {
    return true;
  }
  const code = e.code || e.cause?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
    return true;
  }
  const msg = String(e.message || '').toLowerCase();
  if (
    // Only trust a bare "401" in the text when there is no HTTP status, and never inside a longer number
    (typeof status !== 'number' && /\b401\b/.test(msg)) ||
    msg.includes('invalid api key') ||
    msg.includes('incorrect api key') ||
    msg.includes('unauthorized') ||
    msg.includes('forbidden') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('account_deactivated') ||
    msg.includes('model not found')
  ) {
    return true;
  }
  return false;
}

const RETRY_BASE_DELAY_MS = 5_000;
const RETRY_MAX_DELAY_MS = 60_000;
const MAX_TIMEOUT_RETRIES = 2;

/**
 * Whether repeating a failed model call can help: timeouts, connection errors,
 * rate limits, server errors and unusable (e.g. empty) responses.
 */
export function isRetryableError(e: any): boolean {
  const status = e?.status;
  if (typeof status === 'number') {
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  const code = e?.code || e?.cause?.code;
  return code === 'ECONNREFUSED' || !isNonRecoverableError(e);
}

/**
 * Delay before the given retry (0-based): the server's Retry-After, or exponential backoff with jitter.
 */
function retryDelayMs(e: any, retry: number): number {
  const retryAfter = Number(e?.headers?.get?.('retry-after'));
  if (retryAfter > 0) return Math.min(retryAfter * 1000, RETRY_MAX_DELAY_MS);
  const backoff = Math.min(RETRY_BASE_DELAY_MS * 2 ** retry, RETRY_MAX_DELAY_MS);
  return backoff * (0.75 + Math.random() * 0.5);
}

/**
 * Runs a model call, retrying transient failures up to config.modelMaxRetries times.
 * Timeouts are retried at most twice, since every attempt can block a worker for minutes.
 */
async function withModelRetries<T>(label: string, call: () => Promise<T>, retryTruncated = true): Promise<T> {
  let timeouts = 0;
  for (let retry = 0; ; retry++) {
    try {
      throwIfStopped();
      log.debug(`${label} request sent${retry > 0 ? ` (retry ${retry})` : ''}`);
      return await orStopped(call());
    } catch (e: any) {
      if (e instanceof RunStoppedError) throw e;
      if (e instanceof APIConnectionTimeoutError) timeouts++;
      // The caller has a better prompt for the next attempt
      if (e.truncated && !retryTruncated) throw e;
      // An empty OCR result usually means a blank page, and a cut-off answer is slow and
      // likely to be cut off again, so one retry is enough for both
      if (retry >= config.modelMaxRetries || ((e.emptyContent || e.truncated) && retry >= 1) || timeouts > MAX_TIMEOUT_RETRIES || !isRetryableError(e)) {
        log.error(`${label} API call failed via OpenAI SDK:`, e.message);
        throw e;
      }
      const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
      const delay = isTest ? 0 : retryDelayMs(e, retry);
      log.warn(
        `${label} API call failed (${e.message}). Retry ${retry + 1}/${config.modelMaxRetries} in ${(delay / 1000).toFixed(0)}s...`
      );
      await orStopped(new Promise((resolve) => setTimeout(resolve, delay)));
    }
  }
}

/**
 * Performs a lightweight preflight check against the model endpoint.
 * Throws a fatal error if credentials or connection are non-recoverable.
 */
export async function preflightModelCheck(): Promise<void> {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return;
  }
  try {
    const openai = getOpenAI(config.baseModelApiUrl, config.baseModelApiKey, 'BASE_MODEL_API_URL');
    await openai.chat.completions.create({
      model: config.baseModelName,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
    });
  } catch (e: any) {
    if (isNonRecoverableError(e)) {
      throw new Error(`Model preflight check failed: ${e.message}. Check your models config and BASE_MODEL_API_KEY in .env.`);
    }
  }
}

/**
 * Logs how long a model call took. Behind a LiteLLM proxy, a header names the server that answered.
 */
function logAnswer(startMs: number, completion: OpenAI.ChatCompletion, headers?: Headers): void {
  const server = headers?.get('x-litellm-model-api-base');
  const tokens = completion.usage?.completion_tokens;
  const slow = Date.now() - startMs >= SLOW_CALL_MS;
  log[slow ? 'warn' : 'debug'](
    `${slow ? 'Slow answer' : 'Answer'}: ${elapsed(startMs)} from ${completion.model}${server ? ` at ${server}` : ''}` +
      `${tokens !== undefined ? ` (${tokens} tokens)` : ''}`
  );
}

/**
 * Calls the OpenAI-compatible agentic model with messages. An answer cut off at the output limit is
 * rejected with `truncated: true` and `words`, the length it reached.
 */
export async function callAgenticModel(messages: Message[], options?: { retryTruncated?: boolean }): Promise<string> {
  log.trace(`Prompt:\n${messages.map((m) => `--- ${m.role} ---\n${m.content}`).join('\n')}\n${'='.repeat(50)}`);
  return withModelRetries('LLM', async () => {
    const openai = getOpenAI(config.baseModelApiUrl, config.baseModelApiKey, 'BASE_MODEL_API_URL');
    const startMs = Date.now();
    const { data: response, response: http } = await openai.chat.completions.create({
      model: config.baseModelName,
      messages: messages as any[],
    }).withResponse();
    logAnswer(startMs, response, http.headers);

    const choice = response.choices[0];
    // Saving a cut-off answer would replace a complete page with a partial one
    if (choice?.finish_reason === 'length') {
      throw Object.assign(
        new Error('Invalid LLM response: cut off at the output token limit (finish_reason "length"). Raise max_tokens on the model server'),
        { truncated: true, words: (choice.message?.content ?? '').split(/\s+/).filter(Boolean).length }
      );
    }
    const content = choice?.message?.content;
    if (!content?.trim()) {
      throw new Error('Invalid LLM response: empty message content');
    }
    return content;
  }, options?.retryTruncated);
}

/**
 * Calls the OpenAI-compatible OCR model with an image.
 */
export async function callOcrModel(base64Img: string, format: string): Promise<string> {
  return withModelRetries('OCR', async () => {
    const openai = getOpenAI(config.ocrModelApiUrl, config.ocrModelApiKey, 'OCR_MODEL_API_URL');
    const response = await openai.chat.completions.create({
      model: config.ocrModelName,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Perform OCR on this image and return the text. Do not include markdown code block wraps.',
            },
            {
              type: 'image_url',
              image_url: {
                url: `data:image/${format};base64,${base64Img}`,
              },
            },
          ],
        },
      ],
    });

    const content = response.choices[0]?.message?.content;
    if (!content) {
      throw Object.assign(new Error('Empty OCR response content'), { emptyContent: true });
    }
    return content.trim();
  });
}

/**
 * Calls the OpenAI-compatible Speech-to-Text (STT) model to transcribe an audio file.
 */
export async function callSttModel(audioFilePath: string): Promise<string> {
  return withModelRetries('STT', async () => {
    const openai = getOpenAI(config.sttModelApiUrl, config.sttModelApiKey, 'STT_MODEL_API_URL');
    const fileBuffer = fs.readFileSync(audioFilePath);
    const file = await toFile(fileBuffer, path.basename(audioFilePath));
    const response = await openai.audio.transcriptions.create({
      model: config.sttModelName,
      file,
    });

    const text = typeof response === 'string' ? response : response.text;
    if (!text || !text.trim()) {
      throw new Error('Empty STT transcription response');
    }
    return text.trim();
  });
}

