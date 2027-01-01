import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchWithPinnedDnsAndRedirects } from '../pinned-fetch.js';

/**
 * DNS-pinning TOCTOU follow-up: every resolved record is validated,
 * GET/HEAD may fall through validated addresses on connect failure,
 * other methods must not (the request may have landed), and no
 * pooled/global-agent socket may bypass the pin.
 */
describe('pinned fetch validated-address fallback', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('PINNED-OK');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  // First validated address refuses (nothing listens on 127.0.0.2:port),
  // second is the live server. Both are loopback, allowed explicitly.
  const lookupImpl = async () => [
    { address: '127.0.0.2', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];

  it('GET falls through to the next validated address', async () => {
    const res = await fetchWithPinnedDnsAndRedirects(`http://peer.invalid:${port}/health`, {
      lookupImpl,
      forceSocketPin: true,
      allowLoopbackAndLan: true,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('PINNED-OK');
  });

  it('POST does not fall through after a connect failure', async () => {
    await expect(
      fetchWithPinnedDnsAndRedirects(`http://peer.invalid:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [] }),
        lookupImpl,
        forceSocketPin: true,
        allowLoopbackAndLan: true,
      })
    ).rejects.toThrow();
  });

  it('refuses when any resolved record is blocked, even if another is fine', async () => {
    await expect(
      fetchWithPinnedDnsAndRedirects(`http://peer.invalid:${port}/health`, {
        lookupImpl: async () => [
          { address: '127.0.0.1', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
        forceSocketPin: true,
        allowLoopbackAndLan: true,
      })
    ).rejects.toThrow(/blocked/i);
  });
});
