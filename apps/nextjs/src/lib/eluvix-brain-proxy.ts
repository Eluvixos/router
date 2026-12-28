import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { validateUpstreamHttpEndpoint } from '@eluvixos/router-core';

/**
 * Rewrite legacy `:3588` executive route paths to standalone `:3590` Brain paths:
 * - `/api/v1/secretary/*` -> `/api/v1/*`
 * - `/api/v1/delegate`    -> `/api/v1/work-orders`
 * - `/api/v1/delegate/*`  -> `/api/v1/work-orders/*`
 */
export function rewriteLegacyBrainPathname(pathname: string): string {
  if (/^\/api\/v1\/secretary\/(.+)$/.test(pathname)) {
    return pathname.replace(/^\/api\/v1\/secretary\/(.+)$/, '/api/v1/$1');
  }
  if (pathname === '/api/v1/delegate') {
    return '/api/v1/work-orders';
  }
  if (/^\/api\/v1\/delegate\/(.+)$/.test(pathname)) {
    return pathname.replace(/^\/api\/v1\/delegate\/(.+)$/, '/api/v1/work-orders/$1');
  }
  return pathname;
}

function loadBrainCaCert(): string | undefined {
  const candidates = [
    process.env.ELUVIX_BRAIN_CA_CERT_PATH?.trim(),
    path.join(
      process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
      'eluvix',
      'tls',
      'brain-cert.pem'
    ),
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function requestWithOptionalCa(
  urlStr: string,
  init: { method: string; headers: Headers; body?: ArrayBuffer; ca?: string; timeoutMs: number }
): Promise<Response> {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const headerObj: Record<string, string> = {};
  init.headers.forEach((value, key) => {
    headerObj[key] = value;
  });

  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      parsed,
      {
        method: init.method,
        headers: headerObj,
        timeout: init.timeoutMs,
        ...(isHttps && init.ca ? { ca: init.ca, rejectUnauthorized: true } : isHttps ? { rejectUnauthorized: true } : {}),
      },
      (res) => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else if (v !== undefined) {
            respHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 502;
        const ct = respHeaders.get('content-type') || '';
        if (ct.includes('text/event-stream')) {
          const stream = new ReadableStream({
            start(controller) {
              res.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
              res.on('end', () => controller.close());
              res.on('error', (err) => controller.error(err));
            },
            cancel() {
              res.destroy();
            },
          });
          resolve(new Response(stream, { status, headers: respHeaders }));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve(new Response(Buffer.concat(chunks), { status, headers: respHeaders }));
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Upstream Brain request timed out after ${init.timeoutMs}ms`));
    });
    req.on('error', reject);
    if (init.body && init.body.byteLength > 0) {
      req.write(Buffer.from(init.body));
    }
    req.end();
  });
}

/**
 * Return a proxied `NextResponse` when `ELUVIX_BRAIN_URL` is configured,
 * otherwise `null` so Router can fall back cleanly in standalone/test mode.
 */
export async function maybeProxyToEluvixBrain(req: Request): Promise<NextResponse | null> {
  if (!process.env.ELUVIX_BRAIN_URL?.trim()) return null;
  return proxyToEluvixBrain(req);
}

/**
 * Thin reverse-proxy shim forwarding legacy `/api/v1/secretary/*`,
 * `/api/v1/delegate/*`, `/api/v1/briefing/*`, `/api/v1/approvals/*`,
 * `/api/v1/calendar/*`, and `/api/v1/reminders/*` calls from Eluvix Router
 * (:3588) to the standalone Eluvix Brain (`Eluvixos/eluvix`, default :3590).
 */
export async function proxyToEluvixBrain(req: Request): Promise<NextResponse> {
  const rawBase = process.env.ELUVIX_BRAIN_URL?.trim();
  if (!rawBase) {
    return NextResponse.json(
      {
        error: {
          code: 'eluvix_brain_moved_to_3590',
          message:
            'Eluvix executive brain endpoints moved to Eluvixos/eluvix on port :3590. ' +
            'Set ELUVIX_BRAIN_URL (e.g. https://127.0.0.1:3590) to proxy through :3588.',
        },
      },
      { status: 503 }
    );
  }

  const base = rawBase.replace(/\/+$/, '');
  const validation = await validateUpstreamHttpEndpoint(base, {
    allowLoopbackAndLan: true,
  });
  if (!validation.ok) {
    return NextResponse.json(
      {
        error: {
          code: 'invalid_brain_url',
          message: `ELUVIX_BRAIN_URL rejected by SSRF guard: ${validation.reason}`,
        },
      },
      { status: 502 }
    );
  }

  const incomingUrl = new URL(req.url);
  const rewrittenPath = rewriteLegacyBrainPathname(incomingUrl.pathname);
  const targetUrl = `${base}${rewrittenPath}${incomingUrl.search}`;

  const headers = new Headers();
  for (const [k, v] of req.headers.entries()) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
    headers.set(k, v);
  }
  const prevHops = Number.parseInt(req.headers.get('x-eluvix-hops') || '0', 10) || 0;
  headers.set('x-eluvix-hops', String(Math.max(1, prevHops + 1)));

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const body = hasBody ? await req.arrayBuffer() : undefined;

  const ca = targetUrl.startsWith('https://') ? loadBrainCaCert() : undefined;
  const upstreamRes = ca
    ? await requestWithOptionalCa(targetUrl, {
        method: req.method,
        headers,
        body,
        ca,
        timeoutMs: 30_000,
      })
    : await fetch(targetUrl, {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });

  const respHeaders = new Headers();
  const contentType = upstreamRes.headers.get('content-type');
  if (contentType) respHeaders.set('content-type', contentType);
  for (const h of [
    'x-eluvix-manifest',
    'x-eluvix-scope',
    'x-eluvix-model-ceiling',
    'x-eluvix-tenant',
    'cache-control',
  ]) {
    const val = upstreamRes.headers.get(h);
    if (val) respHeaders.set(h, val);
  }
  const setCookies =
    typeof (upstreamRes.headers as any).getSetCookie === 'function'
      ? (upstreamRes.headers as any).getSetCookie()
      : [];
  if (setCookies.length > 0) {
    for (const sc of setCookies) respHeaders.append('set-cookie', sc);
  } else {
    const single = upstreamRes.headers.get('set-cookie');
    if (single) respHeaders.append('set-cookie', single);
  }

  return new NextResponse(upstreamRes.body, {
    status: upstreamRes.status,
    headers: respHeaders,
  });
}
