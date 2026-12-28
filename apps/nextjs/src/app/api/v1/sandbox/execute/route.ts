import { NextResponse } from 'next/server';
import { resolveUpstreamSecret, validateUpstreamHttpEndpoint } from '@eluvixos/router-core';
import { getRouter } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * H1 sandbox token distribution: POST /api/v1/sandbox/execute
 * Admin/operator-authenticated proxy to the sandbox sidecar. The
 * sidecar token (SANDBOX_AUTH_TOKEN env/SecretRef, or config
 * sandbox.authToken SecretRef) is read server-side only and sent as
 * the Bearer header to the sidecar; it never reaches the browser,
 * layouts, or config exports. No token configured = 503 fail closed.
 */
export async function POST(req: Request) {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
  if (!identity.ok || (identity.role !== 'admin' && identity.role !== 'operator')) {
    return NextResponse.json(
      { error: { message: 'Sandbox execution requires an admin/operator credential.', type: 'invalid_request_error', code: identity.ok ? 'forbidden' : identity.reason } },
      { status: identity.ok ? 403 : 401 }
    );
  }
  let body: any = {};
  try {
    const text = await req.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return NextResponse.json(
      { error: { message: 'Invalid JSON in request body.', type: 'invalid_request_error', code: 'invalid_json' } },
      { status: 400 }
    );
  }
  if (typeof body?.code !== 'string' || !body.code.trim()) {
    return NextResponse.json(
      { error: { message: 'code is required.', type: 'invalid_request_error', code: 'invalid_input' } },
      { status: 400 }
    );
  }
  const sandboxCfg: any = (getRouter().getConfig() as any)?.sandbox ?? {};
  const endpoint = String(sandboxCfg.endpoint || 'http://localhost:3986').replace(/\/+$/, '');
  const check = await validateUpstreamHttpEndpoint(endpoint, { allowLoopbackAndLan: true });
  if (!check.ok) {
    return NextResponse.json(
      { error: { message: 'Sandbox endpoint rejected by the SSRF guard.', type: 'sandbox_error', code: 'ssrf_blocked' } },
      { status: 502 }
    );
  }
  const tokenRaw = process.env.SANDBOX_AUTH_TOKEN || sandboxCfg.authToken;
  const token = tokenRaw ? await resolveUpstreamSecret(String(tokenRaw)) : null;
  if (!token) {
    return NextResponse.json(
      { error: { message: 'Sandbox auth token is not configured server-side (SANDBOX_AUTH_TOKEN).', type: 'sandbox_error', code: 'unconfigured' } },
      { status: 503 }
    );
  }
  const timeoutMs = Math.min(60_000, Math.max(500, Number(body.timeoutMs) || 15_000));
  try {
    const res = await fetch(`${endpoint}/v1/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        code: body.code,
        runtime: typeof body.runtime === 'string' ? body.runtime : sandboxCfg.runtime || 'docker-local',
        image: typeof body.image === 'string' ? body.image : sandboxCfg.image || 'node:22-alpine',
        networkPolicy: typeof body.networkPolicy === 'string' ? body.networkPolicy : sandboxCfg.networkPolicy || 'none',
        allowNetwork: body.allowNetwork === true,
        timeoutMs,
        memoryLimitMb: Number(body.memoryLimitMb) || sandboxCfg.memoryLimitMb || 512,
        cpuCores: Number(body.cpuCores) || 1,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = { exitCode: res.ok ? 0 : 1, stdout: '', stderr: text.slice(0, 4096) }; }
    return NextResponse.json(json as any, { status: res.ok ? 200 : 502 });
  } catch (err) {
    return NextResponse.json(
      { error: { message: `Sandbox sidecar unavailable: ${err instanceof Error ? err.message : 'unknown error'}`, type: 'sandbox_error', code: 'unreachable' } },
      { status: 502 }
    );
  }
}
