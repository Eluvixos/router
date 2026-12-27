import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  proxyToEluvixBrain,
  rewriteLegacyBrainPathname,
} from '@/lib/eluvix-brain-proxy';

describe('eluvix-brain-proxy (:3588 -> :3590 shim)', () => {
  const prevBrainUrl = process.env.ELUVIX_BRAIN_URL;
  const prevCaPath = process.env.ELUVIX_BRAIN_CA_CERT_PATH;

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevBrainUrl === undefined) delete process.env.ELUVIX_BRAIN_URL;
    else process.env.ELUVIX_BRAIN_URL = prevBrainUrl;
    if (prevCaPath === undefined) delete process.env.ELUVIX_BRAIN_CA_CERT_PATH;
    else process.env.ELUVIX_BRAIN_CA_CERT_PATH = prevCaPath;
  });

  it('rewrites legacy /api/v1/secretary/* and /api/v1/delegate* paths cleanly', () => {
    expect(rewriteLegacyBrainPathname('/api/v1/secretary/memory')).toBe('/api/v1/memory');
    expect(rewriteLegacyBrainPathname('/api/v1/secretary/memory/forget')).toBe('/api/v1/memory/forget');
    expect(rewriteLegacyBrainPathname('/api/v1/delegate')).toBe('/api/v1/work-orders');
    expect(rewriteLegacyBrainPathname('/api/v1/delegate/wo_123')).toBe('/api/v1/work-orders/wo_123');
    expect(rewriteLegacyBrainPathname('/api/v1/briefing')).toBe('/api/v1/briefing');
    expect(rewriteLegacyBrainPathname('/api/v1/approvals/apr_1/decide')).toBe('/api/v1/approvals/apr_1/decide');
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
          'set-cookie': 'eluvix_session=abc; HttpOnly; Secure',
        },
      })
    );
    const res = await proxyToEluvixBrain(
      new Request('http://127.0.0.1:3588/api/v1/secretary/memory?scope=personal', {
        headers: {
          Authorization: 'Bearer elx_test_token',
          'x-eluvix-hops': '1',
        },
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-tenant')).toBe('josh');
    expect(res.headers.get('set-cookie')).toContain('eluvix_session=abc');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3590/api/v1/memory?scope=personal');
    const forwardedHeaders = init?.headers as Headers;
    expect(forwardedHeaders.get('x-eluvix-hops')).toBe('2');
    expect(forwardedHeaders.get('authorization')).toBe('Bearer elx_test_token');
  });

  it('performs TLS-verified HTTPS proxy round-trip with ELUVIX_BRAIN_CA_CERT_PATH', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elx-ca-'));
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ]);

    let receivedPath = '';
    let receivedHops = '';
    const server = https.createServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      (req, res) => {
        receivedPath = req.url || '';
        receivedHops = String(req.headers['x-eluvix-hops'] || '');
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-eluvix-tenant': 'mom',
          'x-nonce': crypto.randomBytes(4).toString('hex'),
        });
        res.end(JSON.stringify({ ok: true, proxied: true }));
      }
    );

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      process.env.ELUVIX_BRAIN_URL = `https://127.0.0.1:${port}`;
      process.env.ELUVIX_BRAIN_CA_CERT_PATH = certPath;
      const res = await proxyToEluvixBrain(
        new Request('http://127.0.0.1:3588/api/v1/secretary/memory?scope=health', {
          headers: { 'x-eluvix-hops': '1' },
        })
      );
      expect(res.status).toBe(200);
      expect(receivedPath).toBe('/api/v1/memory?scope=health');
      expect(receivedHops).toBe('2');
      expect(res.headers.get('x-eluvix-tenant')).toBe('mom');
      const json = await res.json();
      expect(json).toEqual({ ok: true, proxied: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
