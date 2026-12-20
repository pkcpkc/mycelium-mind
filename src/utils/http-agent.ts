/**
 * Node's built-in fetch gives up when a response takes longer than 300 s to start, regardless of the
 * timeout of the client using it. Local models can take longer, so model calls use an agent of their own.
 *
 * Node does not export its agent class. It is taken from the default agent instead of adding the `undici`
 * package, whose agents do not work with every version of the built-in fetch.
 */
const AGENT_KEYS = ['undici.globalDispatcher.2', 'undici.globalDispatcher.1'];

/**
 * Creates an agent for the `dispatcher` option of fetch that waits up to `timeoutMs` for a response
 * (0: no limit). Returns undefined if this Node version offers no agent, which leaves its 300 s limit.
 */
export function createFetchAgent(timeoutMs = 0): object | undefined {
  // Node loads fetch, and with it the default agent, on first use
  void globalThis.Response;
  for (const key of AGENT_KEYS) {
    const Agent = (globalThis as any)[Symbol.for(key)]?.constructor;
    if (Agent?.name === 'Agent') return new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  }
  return undefined;
}
