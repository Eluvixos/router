import { NextResponse } from 'next/server';
import { validateUpstreamHttpEndpoint } from '@eluvix/router-core';

/**
 * Thin reverse-proxy shim forwarding legacy `/api/v1/secretary/*` and
 * `/api/v1/briefing/*` calls from Eluvix Router (:3588) to the standalone
 * Eluvix Brain (`Eluvixos/eluvix`, default port :3590).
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
  const targetUrl = `${base}${incomingUrl.pathname}${incomingUrl.search}`;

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

  const upstreamRes = await fetch(targetUrl, {
    method: req.method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });

  const respHeaders = new Headers();
  const contentType = upstreamRes.headers.get('content-type');
  if (contentType) respHeaders.set('content-type', contentType);
  for (const h of ['x-eluvix-manifest', 'x-eluvix-scope', 'x-eluvix-model-ceiling', 'x-eluvix-tenant']) {
    const val = upstreamRes.headers.get(h);
    if (val) respHeaders.set(h, val);
  }
  return new NextResponse(upstreamRes.body, {
    status: upstreamRes.status,
    headers: respHeaders,
  });
}
