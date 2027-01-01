/**
 * Browser-safe Remote Eluvix Federation & Peer helpers.
 *
 * IMPORTANT: This module is imported by client-rendered React Flow components
 * (`EluvixPeerNode.tsx`, `compiler.ts`, `decompiler.ts`, `diagnostics.ts`).
 * Keep ZERO `node:*` imports in this file.
 */

export type EluvixPeerAuthMode = 'api-key' | 'desktop-token';

/** Legacy mode removed (audit C1): the peer's full admin password must never
 * be used as a federation credential. Old configs carrying it are rejected
 * at config validation / header-build time; use a scoped `elx_` key. */
export const REMOVED_ELUVIX_PEER_AUTH_MODE = 'admin-password';

export interface EluvixPeerModalities {
  chat?: boolean;
  embeddings?: boolean;
  audio?: boolean;
  images?: boolean;
  rerank?: boolean;
}

export interface EluvixPeerConfig {
  /**
   * Authentication header convention expected by the remote Eluvix instance:
   * - `'api-key'` (default): `Authorization: Bearer elx_...` (Next.js `:3588` or Desktop `:3001`)
   * - `'desktop-token'`: `x-eluvix-desktop-token: <token>` + `Authorization: Bearer <token>` (Desktop `:3001`)
   */
  authMode?: EluvixPeerAuthMode;
  /**
   * Optional SHA-256 X.509 leaf certificate (or SPKI) fingerprint pin
   * (64 hex chars or colon-separated `AA:BB:...`, optional `SHA256:` prefix).
   * Enables authenticated HTTPS against a remote GPU machine's `mkcert` / self-signed
   * certificate without weakening global TLS verification.
   */
  tlsFingerprintSha256?: string;
  /**
   * Optional PEM-encoded root CA certificate (e.g., remote GPU host's `mkcert` `rootCA.pem`).
   */
  caCertPem?: string;
  /**
   * When `true`, permits a self-signed/mkcert certificate ONLY in combination
   * with a `tlsFingerprintSha256` pin or a `caCertPem` CA, and only when the
   * resolved target IP is private LAN/loopback/Tailscale. On its own it never
   * trusts an arbitrary LAN certificate (audit C1). Defaults to `false`.
   */
  allowSelfSignedLan?: boolean;
  /**
   * Treat this Remote Eluvix GPU peer as sovereign operator-owned hardware (`$0.00` cost
   * and eligible under `egressPolicy: 'local-only'` when hosted on private LAN/Tailscale
   * or pinned via `tlsFingerprintSha256` / `caCertPem`). Defaults to `true`.
   */
  sovereignLocal?: boolean;
  /**
   * Filter virtual router aliases (`auto`) during `/v1/models` discovery so concrete
   * remote `vLLM`, `Ollama`, `llama.cpp`, and `RamaLama` models populate cleanly.
   * Defaults to `true`.
   */
  excludeVirtualAliases?: boolean;
  /**
   * Optional human-readable label or hostname of the remote GPU host (e.g., `gpu-rig-01`).
   */
  remoteInstanceLabel?: string;
  /**
   * Enabled multi-modal forwarding capabilities across the peer link.
   */
  forwardModalities?: EluvixPeerModalities;
  /**
   * Audience named in signed per-user federation assertions sent to
   * this peer (audit H5). Must match the peer's
   * ELUVIX_FEDERATION_AUDIENCE. Defaults to 'eluvix-peer'; set a
   * per-peer value so an assertion minted for one peer cannot be
   * replayed to another that shares the same credential.
   */
  assertionAudience?: string;
  /**
   * Send signed per-user assertions (x-eluvix-user-assertion) with
   * federated requests. Defaults to true when a non-default user is
   * authenticated locally; set false only for peers that reject
   * unknown headers.
   */
  sendUserAssertions?: boolean;
}

export const MAX_ELUVIX_PEER_CHAIN_HOPS = 3;

export const ELUVIX_VIRTUAL_MODEL_ALIASES = new Set<string>([
  'auto',
  'eluvix/auto',
]);

/**
 * Normalizes a SHA-256 certificate fingerprint (`SHA256:AA:BB:...` or `aabb...`)
 * to lowercase 64-character hex. Returns `null` if invalid.
 */
export function normalizeSha256Fingerprint(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/^sha-?256\s*[:=]\s*/i, '')
    .replace(/[:\s-]/g, '')
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Formats a 64-hex SHA-256 fingerprint as uppercase colon-delimited `AA:BB:...` for UI display.
 */
export function formatSha256Fingerprint(raw?: string | null): string {
  const norm = normalizeSha256Fingerprint(raw);
  if (!norm) return (raw || '').trim();
  return (
    norm
      .toUpperCase()
      .match(/.{1,2}/g)
      ?.join(':') || norm.toUpperCase()
  );
}

/**
 * Normalizes a Remote Eluvix endpoint URL (`https://gpu:3588`, `https://gpu:3588/v1`,
 * `https://gpu:3588/api/v1/`, `http://10.0.0.50:3001`) into its clean origin+base prefix
 * without trailing `/v1` or `/api/v1`, plus canonical `/v1` API base.
 */
export function normalizeEluvixPeerEndpoint(endpoint: string): {
  rootBase: string;
  v1Base: string;
  apiV1Base: string;
} {
  const trimmed = (endpoint || '').trim().replace(/\/+$/, '');
  const rootBase = trimmed
    .replace(/\/api\/v1$/i, '')
    .replace(/\/v1$/i, '');
  const preservedApiV1 = /\/api\/v1$/i.test(trimmed);
  return {
    rootBase,
    v1Base: preservedApiV1 ? `${rootBase}/api/v1` : `${rootBase}/v1`,
    apiV1Base: `${rootBase}/api/v1`,
  };
}

/**
 * Builds authentication headers for a Remote Eluvix peer according to `authMode`.
 */
export function buildEluvixPeerAuthHeaders(
  secret?: string,
  authMode: EluvixPeerAuthMode = 'api-key'
): Record<string, string> {
  if ((authMode as string) === REMOVED_ELUVIX_PEER_AUTH_MODE) {
    throw new Error(
      "eluvixPeer.authMode 'admin-password' was removed: use a scoped elx_ API key for peer federation"
    );
  }
  const headers: Record<string, string> = {};
  const token = (secret || '').trim();
  if (!token) return headers;
  headers['Authorization'] = `Bearer ${token}`;
  if (authMode === 'desktop-token') {
    headers['x-eluvix-desktop-token'] = token;
  }
  return headers;
}

/**
 * Parses `x-eluvix-peer-chain` header into sanitized instance identifiers.
 */
export function parseEluvixPeerChain(headerValue?: string | null): string[] {
  if (!headerValue || typeof headerValue !== 'string') return [];
  return headerValue
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && /^[A-Za-z0-9._:-]{1,96}$/.test(part))
    .slice(0, 32);
}

/**
 * Checks whether an incoming `x-eluvix-peer-chain` contains a routing cycle
 * (`currentInstanceId` already visited) or exceeds `maxHops`.
 */
export function checkEluvixPeerChainLoop(
  headerValue: string | null | undefined,
  currentInstanceId: string,
  maxHops: number = MAX_ELUVIX_PEER_CHAIN_HOPS
): { ok: true; chain: string[]; nextHeader: string } | { ok: false; reason: string; chain: string[] } {
  const chain = parseEluvixPeerChain(headerValue);
  if (chain.includes(currentInstanceId)) {
    return {
      ok: false,
      reason: `Peer routing cycle detected: instance "${currentInstanceId}" already present in x-eluvix-peer-chain (${chain.join(' -> ')} -> ${currentInstanceId}).`,
      chain,
    };
  }
  if (chain.length >= maxHops) {
    return {
      ok: false,
      reason: `Maximum federated Eluvix peer hops exceeded (${chain.length} >= ${maxHops}): ${chain.join(' -> ')}.`,
      chain,
    };
  }
  const nextChain = [...chain, currentInstanceId];
  return {
    ok: true,
    chain,
    nextHeader: nextChain.join(','),
  };
}

/**
 * Checks whether a hostname or IP literal belongs to private LAN, loopback,
 * RFC1918 (`10/8`, `172.16/12`, `192.168/16`), Tailscale CGNAT (`100.64.0.0/10`
 * excluding Alibaba IMDS `100.100.100.200` and `.ts.net`), or IPv6 ULA (`fc00::/7`
 * excluding AWS IMDS `fd00:ec2::254`).
 */
export function isPrivateLanOrTailscaleHost(rawHost: string): boolean {
  let host = (rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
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

  // Never treat 0.0.0.0, cloud IMDS, or .internal as trusted LAN
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '100.100.100.200' ||
    host === 'fd00:ec2::254' ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:') ||
    host.endsWith('.internal')
  ) {
    return false;
  }

  if (host === 'localhost' || host === '::1') return true;

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((n) => Number(n));
    if (octets.some((o) => o < 0 || o > 255)) return false;
    const [a, b] = octets;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    // Tailscale / WireGuard CGNAT 100.64.0.0/10 (100.64.x.x - 100.127.x.x), excluding 100.100.100.200 above
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // IPv6 Unique Local Address fc00::/7 (fc00:: - fdff::), excluding fd00:ec2::254 above
  if (host.includes(':') && /^f[cd][0-9a-f]{0,2}:/i.test(host)) {
    return true;
  }

  if (
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.ts.net')
  ) {
    return true;
  }

  return false;
}


/** True for loopback host literals / localhost (plain HTTP is only OK here). */
export function isLoopbackHost(rawHost: string): boolean {
  const host = (rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Audit H6: a peer credential + prompts must never ride plain HTTP to a
 * non-loopback host (the first request leaks before any HTTPS upgrade).
 * Returns an error string, or null when the endpoint is acceptable:
 * https anywhere, http only to loopback.
 */
export function eluvixPeerEndpointProblem(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL((endpoint || '').trim());
  } catch {
    return 'eluvix peer endpoint is not a valid URL';
  }
  if (url.username || url.password) return 'eluvix peer endpoint must not embed credentials';
  if (!url.hostname) return 'eluvix peer endpoint must include a host';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return null;
  return 'eluvix peer endpoint must use https:// (http:// is only allowed to loopback)';
}

/** Next x-eluvix-hops value (audit M2): always increments, clamped. */
export function nextEluvixPeerHops(current: string | null | undefined): number {
  const parsed = Number.parseInt(String(current ?? ''), 10);
  const base = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1000) : 0;
  return base + 1;
}

/**
 * Filters discovered models from a Remote Eluvix peer so virtual aliases (`auto`)
 * do not pollute concrete remote engine lists unless explicitly kept.
 */
export function filterEluvixPeerModels<T extends { id: string }>(
  models: string[],
  details: T[],
  excludeVirtualAliases = true
): { models: string[]; details: T[] } {
  if (!excludeVirtualAliases) {
    return { models, details };
  }
  const filteredModels = models.filter(
    (id) => !ELUVIX_VIRTUAL_MODEL_ALIASES.has(id.trim().toLowerCase())
  );
  const filteredDetails = details.filter(
    (d) => !ELUVIX_VIRTUAL_MODEL_ALIASES.has((d.id || '').trim().toLowerCase())
  );
  // If the peer ONLY returned 'auto' (e.g. zero concrete models exposed), keep original so discovery isn't empty
  if (filteredModels.length === 0 && models.length > 0) {
    return { models, details };
  }
  return { models: filteredModels, details: filteredDetails };
}
