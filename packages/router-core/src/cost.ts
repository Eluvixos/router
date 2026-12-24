import type { UpstreamConfig } from './index.js';
import { isDedicatedAudioUpstreamType } from './audio.js';
import {
  isPrivateLanOrTailscaleHost,
  normalizeSha256Fingerprint,
} from './eluvix-peer.js';

/**
 * Whether an endpoint points at a cloud instance metadata service (IMDS).
 */
export function isCloudMetadataEndpoint(endpoint: string): boolean {
  try {
    let host = new URL(endpoint).hostname.toLowerCase().replace(/^\[|\]$/g, '').trim();
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice(7);
      const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
      if (hexMatch) {
        const high = parseInt(hexMatch[1], 16);
        const low = parseInt(hexMatch[2], 16);
        host = `${(high >>> 8) & 255}.${high & 255}.${(low >>> 8) & 255}.${low & 255}`;
      } else {
        host = mapped;
      }
    }
    // Strip a trailing dot so "metadata.google.internal." matches too.
    host = host.replace(/\.$/, '');
    return (
      host.startsWith('169.254.') ||
      host === '169.254.169.254' ||
      host === '100.100.100.200' ||
      host === 'fd00:ec2::254' ||
      host.startsWith('fe80:') ||
      host.startsWith('64:ff9b::') ||
      host === 'metadata.google.internal' ||
      host.endsWith('.metadata.google.internal') ||
      host === 'metadata.azure.com'
    );
  } catch {
    return false;
  }
}

/**
 * Whether a hostname is loopback or LAN by the SSRF guard's rules
 * (`ssrf-guard.ts`): `localhost`, `127.0.0.0/8`, `::1`, RFC1918
 * (`10/8`, `172.16/12`, `192.168/16`), and the `.local`/`.lan`/`.home`
 * suffixes. Deliberately NOT `0.0.0.0` (the guard always blocks it — it
 * is "this network", not a loopback address) and NOT `.internal` (the
 * guard always blocks cloud-internal suffixes). Used both for the
 * `providerIsLocal` advisory check and for the host-based locality test
 * below, so the two cannot drift apart again.
 */
function isLoopbackOrLanHostname(host: string): boolean {
  // H14: lexical suffixes (.local/.lan/.home/.ts.net) are hints, not proof
  // of locality — a public DNS name can carry them. Only localhost and
  // private/loopback/CGNAT/ULA IP literals classify as local here; the
  // pinned-fetch layer separately verifies the resolved IP at connect time.
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/\.(local|lan|home|ts\.net)$/.test(h)) return false;
  return isPrivateLanOrTailscaleHost(h);
}

/**
 * Trusted-remote (pinned/CA sovereign peer on a public address) is NOT
 * local for egress purposes; callers that want to allow it must opt in
 * explicitly rather than inheriting local-only eligibility.
 */
export function isTrustedRemoteUpstream(upstream: UpstreamConfig): boolean {
  return Boolean(
    upstream?.type === 'eluvix' &&
      upstream.eluvixPeer?.sovereignLocal === true &&
      (Boolean(normalizeSha256Fingerprint(upstream.eluvixPeer.tlsFingerprintSha256)) ||
        Boolean(upstream.eluvixPeer.caCertPem?.trim())) &&
      !isLocalUpstream(upstream)
  );
}

/**
 * Whether an endpoint string points at a loopback/LAN host (HTTP(S)
 * URLs only; anything else returns false). Exported for harness
 * adapters that must decide whether a credential may be attached to
 * a configured endpoint (e.g. the cai MCP passthrough).
 */
export function isLoopbackOrLanEndpoint(endpoint: string): boolean {
  let host: string;
  try {
    host = new URL(endpoint.trim().toLowerCase()).hostname
      .replace(/^\[|\]$/g, '')
      .trim();
  } catch {
    return false;
  }
  return isLoopbackOrLanHostname(host);
}

/**
 * Whether serving a prompt through this upstream keeps the prompt on the
 * user's own machine / LAN.
 */
export function isLocalUpstream(upstream: UpstreamConfig): boolean {
  if (!upstream) return false;
  if (isCloudMetadataEndpoint(upstream.endpoint || '')) return false;
  if (upstream.type === 'antigravity') return false;
  if (upstream.type === 'eluvix') {
    if (upstream.eluvixPeer?.sovereignLocal === false) {
      return false;
    }
    if (isLoopbackOrLanEndpoint(upstream.endpoint || '')) {
      return true;
    }
    // H14: external + sovereignLocal + pin/CA is trusted-remote, not
    // local (see isTrustedRemoteUpstream); it must not satisfy
    // egressPolicy:'local-only'.
    return false;
  }
  if (upstream.type === 'harness' && upstream.harness?.kind === 'antigravity-sdk') {
    // Locality is decided by the SDK mode, not by the advisory
    // providerIsLocal flag or the (non-HTTP) endpoint: litert runs the
    // checkpoint on this machine, openai is local only when its base_url
    // host is loopback/LAN, gemini is cloud. Unknown/missing mode fails
    // closed (not local) so egressPolicy:'local-only' refuses it.
    const sdk = upstream.harness.antigravitySdk;
    if (sdk?.mode === 'litert') return true;
    if (sdk?.mode === 'openai') {
      return isLoopbackOrLanEndpoint(sdk.baseUrl || upstream.endpoint || '');
    }
    return false;
  }
  if (upstream.type === 'harness' && upstream.harness?.providerIsLocal !== undefined) {
    // L6: `providerIsLocal` is advisory, not decisive, for HTTP(S)
    // harness endpoints — a config boolean must not be able to declare
    // an arbitrary remote harness "local" and bypass
    // `egressPolicy: local-only`. It only counts when the endpoint host
    // is itself loopback/LAN. Non-HTTP schemes (trueforge://,
    // inprocess://, opencode://, …) keep the old behavior: they are
    // in-process/embedded by construction, and the scheme checks below
    // decide their locality.
    if (/^https?:\/\//i.test((upstream.endpoint || '').trim())) {
      return (
        upstream.harness.providerIsLocal === true &&
        isLoopbackOrLanEndpoint(upstream.endpoint || '')
      );
    }
    return upstream.harness.providerIsLocal;
  }
  // Harness² (kind 'harness2') is cloud by default, fail closed: the
  // executor's network is unrestricted upstream and its models may be
  // anywhere the operator wired them, so locality is never derived from
  // the endpoint scheme (harness2://…), an embedded flag, or a loopback
  // gateway URL. The only way in is the operator's explicit
  // providerIsLocal assertion, handled by the branch above (and, for
  // HTTP(S) endpoints, still gated on a loopback/LAN host there).
  if (upstream.type === 'harness' && upstream.harness?.kind === 'harness2') {
    return false;
  }
  // CrewsAIdarr (kind 'cai') is cloud by default, fail closed: the
  // driven agent is autonomous code steered by prompt text, its model
  // calls go wherever the gateway routes them, and a shell-enabled run
  // has the operator's full network reach. Locality is never derived
  // from the cai:// scheme or a loopback gateway URL; the only way in
  // is the operator's explicit providerIsLocal assertion, handled by
  // the branch above.
  if (upstream.type === 'harness' && upstream.harness?.kind === 'cai') {
    return false;
  }
  const endpoint = (upstream.endpoint || '').trim().toLowerCase();
  if (
    (upstream.harness?.embedded === true &&
      (!/^https?:\/\//i.test(endpoint) || isLoopbackOrLanEndpoint(endpoint))) ||
    endpoint.startsWith('trueforge://') ||
    endpoint.startsWith('inprocess://') ||
    endpoint.startsWith('opencode://') ||
    endpoint.startsWith('opencode-eluvix://') ||
    endpoint.startsWith('swe-agent://') ||
    endpoint.startsWith('cline://') ||
    endpoint.startsWith('plandex://')
  ) {
    return true;
  }
  if (endpoint.startsWith('cli://')) return false;
  if (endpoint.startsWith('acp://')) {
    // An ACP endpoint is not local unless explicitly declared so. The old
    // default treated undeclared remote ACP endpoints as on-machine for
    // egress purposes (harness upstreams were fixed in T1; non-harness
    // upstreams kept the legacy local-unless-declared-otherwise default).
    return upstream.harness?.providerIsLocal === true;
  }
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase().replace(/^\[|\]$/g, '').trim();
  } catch {
    return false;
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const high = parseInt(hexMatch[1], 16);
      const low = parseInt(hexMatch[2], 16);
      host = `${(high >>> 8) & 255}.${high & 255}.${(low >>> 8) & 255}.${low & 255}`;
    } else {
      host = mapped;
    }
  }
  // L6: aligned with the SSRF guard — `0.0.0.0` and `.internal` are NOT
  // local (the guard always blocks both). The old code treated them as
  // local here, so a `0.0.0.0` / `.internal` upstream was classified as
  // on-machine for egress purposes.
  if (isLoopbackOrLanHostname(host)) return true;
  return false;
}


/**
 * Strict loopback/in-process locality for manifest modelCeiling
 * 'local-only' (Phase 1a): the prompt never leaves this machine.
 * LAN upstreams satisfy 'lan' (isLocalUpstream) but NOT this.
 */
export function isLoopbackUpstream(upstream: UpstreamConfig): boolean {
  if (!upstream) return false;
  if (isCloudMetadataEndpoint(upstream.endpoint || '')) return false;
  if (upstream.type === 'antigravity') return false;
  if (upstream.type === 'harness' && upstream.harness?.kind === 'antigravity-sdk') {
    const sdk = upstream.harness.antigravitySdk;
    if (sdk?.mode === 'litert') return true;
    if (sdk?.mode === 'openai') return isLoopbackEndpoint(sdk.baseUrl || upstream.endpoint || '');
    return false;
  }
  if (upstream.type === 'harness' && upstream.harness?.kind === 'harness2') return false;
  // cai: same fail-closed posture as harness2 (see isLocalUpstream).
  if (upstream.type === 'harness' && upstream.harness?.kind === 'cai') return false;
  const endpoint = (upstream.endpoint || '').trim().toLowerCase();
  if (
    endpoint.startsWith('trueforge://') ||
    endpoint.startsWith('inprocess://') ||
    endpoint.startsWith('opencode://') ||
    endpoint.startsWith('opencode-eluvix://') ||
    endpoint.startsWith('swe-agent://') ||
    endpoint.startsWith('cline://') ||
    endpoint.startsWith('plandex://')
  ) {
    return true;
  }
  if (upstream.harness?.embedded === true && !/^https?:\/\//i.test(endpoint)) return true;
  return isLoopbackEndpoint(endpoint);
}

function isLoopbackEndpoint(endpoint: string): boolean {
  let host: string;
  try {
    host = new URL(endpoint.trim().toLowerCase()).hostname.replace(/^\[|\]$/g, '').trim();
  } catch {
    return false;
  }
  if (host.startsWith('::ffff:')) host = host.slice(7);
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Manifest modelCeiling check for one upstream (Phase 1a hard filter). */
export function upstreamSatisfiesModelCeiling(
  upstream: UpstreamConfig,
  ceiling: 'local-only' | 'lan' | 'cloud-allowed'
): boolean {
  if (ceiling === 'cloud-allowed') return true;
  if (ceiling === 'lan') return isLocalUpstream(upstream);
  return isLoopbackUpstream(upstream);
}

/**
 * Computes the effective USD cost per 1,000 tokens for an upstream.
 * Explicit `upstream.costPer1kTokens` always takes precedence; otherwise external
 * cloud APIs (`openai-compatible`, `billama`, `anthropic`) default to `$0.005/1K`
 * while local engines and subscription CLI agents default to `$0.00`.
 */
export function getEffectiveCostPer1kTokens(upstream: UpstreamConfig): number {
  if (typeof upstream.costPer1kTokens === 'number' && Number.isFinite(upstream.costPer1kTokens)) {
    return Math.max(0, upstream.costPer1kTokens);
  }
  // Pinned sovereign peer on a public address is the operator's own
  // hardware: $0 even though it is trusted-remote, not local (H14).
  if (isTrustedRemoteUpstream(upstream)) return 0;
  if (
    !isLocalUpstream(upstream) &&
    (upstream.type === 'openai-compatible' ||
      upstream.type === 'billama' ||
      upstream.type === 'anthropic' ||
      upstream.type === 'eluvix')
  ) {
    return 0.005;
  }
  return 0;
}

export interface CacheTokenUsage {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Estimates total USD spend for a completed request on `upstream`, accounting
 * for prompt-cache read discounts (default `0.1x` on Anthropic/OpenAI) and
 * cache creation writes (default `1.25x` on Anthropic).
 */
export function estimateUpstreamRequestCostUsd(
  upstream: UpstreamConfig,
  promptTokens: number,
  completionTokens: number,
  cacheUsage?: CacheTokenUsage
): number {
  const rate = getEffectiveCostPer1kTokens(upstream);
  if (rate <= 0) return 0;

  const cacheRead = Math.max(0, cacheUsage?.cacheReadTokens || 0);
  const cacheWrite = Math.max(0, cacheUsage?.cacheWriteTokens || 0);
  const readMultiplier =
    typeof upstream.cacheReadMultiplier === 'number' && Number.isFinite(upstream.cacheReadMultiplier)
      ? Math.max(0, upstream.cacheReadMultiplier)
      : 0.1;
  const writeMultiplier =
    typeof upstream.cacheWriteMultiplier === 'number' && Number.isFinite(upstream.cacheWriteMultiplier)
      ? Math.max(0, upstream.cacheWriteMultiplier)
      : 1.25;

  const uncachedPrompt = Math.max(0, (promptTokens || 0) - cacheRead - cacheWrite);
  const effectiveTokens =
    uncachedPrompt +
    cacheRead * readMultiplier +
    cacheWrite * writeMultiplier +
    Math.max(0, completionTokens || 0);

  return Number(((effectiveTokens / 1000) * rate).toFixed(6));
}

/**
 * Whether an upstream can serve requests that contain images.
 */
export function isVisionCapableUpstream(upstream: UpstreamConfig): boolean {
  if (!upstream) return false;
  if (isDedicatedAudioUpstreamType(upstream.type)) return false;
  if (upstream.type === 'comfyui') {
    return Boolean(upstream.capabilities?.includes('vision-input'));
  }
  if (upstream.capabilities?.includes('vision')) return true;
  if (
    upstream.type === 'openai-compatible' ||
    upstream.type === 'anthropic' ||
    upstream.type === 'antigravity' ||
    upstream.type === 'billama'
  ) {
    return true;
  }
  if (upstream.type === 'eluvix' && upstream.models?.includes('*')) {
    return true;
  }
  return (
    Array.isArray(upstream.models) &&
    upstream.models.some((m) =>
      /gpt-4o|gpt-4-turbo|claude|gemini|llava|-vl\b|vision|omni|pixtral|gemma-?[34]|minicpm-v|internvl|molmo/i.test(m)
    )
  );
}
