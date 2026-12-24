export * from './types.js';
export * from './env.js';
export * from './approval.js';
export * from './deep-guard.js';
export * from './trueforge.js';
export * from './opencode.js';
export * from './swe-agent.js';
export * from './cline.js';
export * from './plandex.js';
export * from './acp.js';
export * from './openhands.js';
export * from './mastra.js';
export * from './letta.js';
export * from './a2a.js';
export * from './multica.js';
export * from './multica-ingestion.js';
export * from './antigravity-sdk.js';
export * from './harness2.js';
export * from './cai.js';

import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { forwardA2aHarness } from './a2a.js';
import { forwardAcpHarness } from './acp.js';
import { forwardClineHarness } from './cline.js';
import { forwardLettaHarness } from './letta.js';
import { forwardMastraHarness } from './mastra.js';
import { forwardMulticaHarness } from './multica.js';
import { forwardAntigravitySdkHarness } from './antigravity-sdk.js';
import { forwardHarness2Harness } from './harness2.js';
import { forwardCaiHarness } from './cai.js';
import type { MulticaIngestionDeps } from './multica-ingestion.js';
import { forwardOpencodeHarness } from './opencode.js';
import { forwardOpenHandsHarness } from './openhands.js';
import { forwardPlandexHarness } from './plandex.js';
import { forwardSweAgentHarness } from './swe-agent.js';
import { forwardTrueForgeHarness } from './trueforge.js';
import { fetchWithPinnedDnsAndRedirects } from '../pinned-fetch.js';
import { resolveUpstreamSecret } from '../secrets.js';
import type { HarnessKind } from './types.js';

/**
 * Resolve the harness kind for an upstream. An explicit `harness.kind`
 * always wins. When the harness block (or its kind) is absent — e.g. a
 * hand-edited or API-written config — the kind is inferred from the
 * endpoint scheme instead of blindly defaulting to TrueForge: `acp://`
 * (and `cli://` agent wrappers) route to the ACP stdio forwarder, HTTP(S)
 * endpoints route to the TrueForge REST forwarder. This matches the
 * inference the router's model detection already applies.
 */
export function resolveHarnessKind(upstream: UpstreamConfig): HarnessKind {
  if (upstream.harness?.kind) {
    return upstream.harness.kind;
  }
  const endpoint = (upstream.endpoint || '').trim().toLowerCase();
  if (endpoint.startsWith('acp://') || endpoint.startsWith('cli://')) {
    return 'acp';
  }
  if (endpoint.startsWith('opencode-eluvix://') || endpoint.startsWith('opencode://')) {
    return 'opencode';
  }
  if (endpoint.startsWith('swe-agent://')) {
    return 'swe-agent';
  }
  if (endpoint.startsWith('cline://')) {
    return 'cline';
  }
  if (endpoint.startsWith('plandex://')) {
    return 'plandex';
  }
  if (endpoint.startsWith('antigravity-sdk://')) {
    return 'antigravity-sdk';
  }
  if (endpoint.startsWith('harness2://')) {
    return 'harness2';
  }
  if (endpoint.startsWith('cai://')) {
    return 'cai';
  }
  return 'trueforge';
}

export async function forwardHarnessRequest(
  upstream: UpstreamConfig,
  request: ChatRequest,
  timeoutMs = 60000,
  clientSignal?: AbortSignal,
  scope?: RequestScope,
  hops = 0,
  ingestionDeps?: MulticaIngestionDeps
): Promise<Response> {
  const kind = resolveHarnessKind(upstream);
  if (kind === 'trueforge') {
    return forwardTrueForgeHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'opencode') {
    return forwardOpencodeHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'swe-agent') {
    return forwardSweAgentHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'cline') {
    return forwardClineHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'plandex') {
    return forwardPlandexHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'acp') {
    return forwardAcpHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'openhands') {
    return forwardOpenHandsHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'mastra') {
    return forwardMastraHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'letta') {
    return forwardLettaHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'a2a') {
    return forwardA2aHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'multica') {
    return forwardMulticaHarness(upstream, request, timeoutMs, clientSignal, scope, hops, ingestionDeps);
  }
  if (kind === 'antigravity-sdk') {
    return forwardAntigravitySdkHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'harness2') {
    return forwardHarness2Harness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }
  if (kind === 'cai') {
    return forwardCaiHarness(upstream, request, timeoutMs, clientSignal, scope, hops);
  }

  // kind === 'hermes': OpenAI-compatible HTTP endpoint with origin + hop headers
  const trimmed = upstream.endpoint.trim().replace(/\/+$/, '');
  const url = trimmed.endsWith('/v1')
    ? `${trimmed}/chat/completions`
    : `${trimmed}/v1/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-origin': 'harness',
    'x-eluvix-hops': String(hops + 1)
  };
  // M10: resolve SecretRefs (env:/file:/vault:/bao:/keychain:) before
  // sending the key — the raw reference string must never go out as a
  // Bearer token (see trueforge.ts for the full note). An unresolvable
  // reference sends no Authorization header at all.
  const resolvedApiKey = upstream.apiKey
    ? await resolveUpstreamSecret(upstream.apiKey)
    : undefined;
  if (resolvedApiKey) {
    headers['Authorization'] = `Bearer ${resolvedApiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Hermes harness timed out after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs
  );
  if (clientSignal) {
    if (clientSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Client aborted request', 'AbortError');
    }
    clientSignal.addEventListener('abort', () => controller.abort(clientSignal.reason), { once: true });
  }

  try {
    const res = await fetchWithPinnedDnsAndRedirects(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      signal: controller.signal
    });
    clearTimeout(timer);
    const resHeaders = new Headers(res.headers);
    resHeaders.set('x-eluvix-model', request.model || 'hermes-agent');
    resHeaders.set('x-eluvix-harness', 'hermes');
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: resHeaders
    });
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}
