import * as http from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFetchAgent } from '../utils/http-agent.js';
import { getOpenAI } from '../utils/openai-api.js';

describe('createFetchAgent', () => {
  let server: http.Server;
  let url: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      setTimeout(() => res.end('{"choices":[{"message":{"content":"ok"}}]}'), req.url === '/slow' ? 3000 : 0);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });

  it('replaces the response time limit of the built-in fetch', async () => {
    const limited = { dispatcher: createFetchAgent(500) } as RequestInit;
    const unlimited = { dispatcher: createFetchAgent() } as RequestInit;
    expect(createFetchAgent()).toBeDefined();
    await expect(fetch(`${url}/slow`, limited)).rejects.toThrow('fetch failed');
    expect((await fetch(`${url}/slow`, unlimited)).status).toBe(200);
  }, 15_000);

  it('is used by the model client', async () => {
    const client = getOpenAI(`${url}/v1`, 'x');
    expect((client as any).fetchOptions?.dispatcher).toBeDefined();
    await expect(client.chat.completions.create({ model: 'm', messages: [] })).resolves.toBeDefined();
  });
});
