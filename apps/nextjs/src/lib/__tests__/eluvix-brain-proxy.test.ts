import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';

describe('eluvix-brain-proxy (:3588 -> :3590 shim)', () => {
  const prevBrainUrl = process.env.ELUVIX_BRAIN_URL;

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevBrainUrl === undefined) delete process.env.ELUVIX_BRAIN_URL;
    else process.env.ELUVIX_BRAIN_URL = prevBrainUrl;
  });

  it('returns 503 eluvix_brain_moved_to_3590 when ELUVIX_BRAIN_URL is unset', async () => {
    delete process.env.ELUVIX_BRAIN_URL;
    const res = await proxyToEluvixBrain(new Request('http://127.0.0.1:3588/api/v1/briefing'));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('eluvix_brain_moved_to_3590');
  });

  it('blocks cloud metadata SSRF targets in ELUVIX_BRAIN_URL', async () => {
    process.env.ELUVIX_BRAIN_URL = 'http://169.254.169.254';
    const res = await proxyToEluvixBrain(new Request('http://127.0.0.1:3588/api/v1/briefing'));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error.code).toBe('invalid_brain_url');
  });

  it('forwards request to ELUVIX_BRAIN_URL and increments x-eluvix-hops', async () => {
    process.env.ELUVIX_BRAIN_URL = 'http://127.0.0.1:3590';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-eluvix-tenant': 'josh',
        },
      })
    );
    const res = await proxyToEluvixBrain(
      new Request('http://127.0.0.1:3588/api/v1/briefing?peek=true', {
        headers: {
          Authorization: 'Bearer elx_test_token',
          'x-eluvix-hops': '1',
        },
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-tenant')).toBe('josh');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3590/api/v1/briefing?peek=true');
    const forwardedHeaders = init?.headers as Headers;
    expect(forwardedHeaders.get('x-eluvix-hops')).toBe('2');
    expect(forwardedHeaders.get('authorization')).toBe('Bearer elx_test_token');
  });
});
