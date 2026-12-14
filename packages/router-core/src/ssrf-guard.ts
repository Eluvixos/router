/**
 * Unified browser-safe SSRF & Cloud Metadata Guard for Eluvix.
 *
 * The lexical checks in this module (`isBlockedSsrfHost`,
 * `validateUpstreamHttpEndpointLexical`, `isBlockedMetadataOrInvalidHost`)
 * have zero static `node:*` imports, so they can be safely bundled in both
 * server runtimes (`@eluvix/router-core`, `apps/nextjs`, `apps/desktop`)
 * and client graph compilers/inspectors. The DNS-aware validator
 * (`validateUpstreamHttpEndpoint`) resolves the hostname with
 * `node:dns/promises` via a dynamic import, so the module keeps no static
 * Node dependency; in an environment where that import is unavailable
 * (e.g. a browser bundle) DNS resolution fails and validation fails
 * closed. Server-side callers must use the async validator; sync-only
 * callers (CLI arg parsing, webhook registration) use the lexical
 * validator and accept that a DNS name is only checked lexically there.
 *
 * Modes:
 * - `allowLoopbackAndLan: false` (default): Strict public-internet egress guard.
 *   Blocks loopback, RFC1918 private LAN, CGNAT, link-local, cloud IMDS
 *   (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`, `metadata.google.internal`),
 *   NAT64 (`64:ff9b::/96`), IPv4-mapped/compatible IPv6, multicast, and internal suffixes.
 * - `allowLoopbackAndLan: true`: Local/LAN engine guard (for ComfyUI, Ollama,
 *   RamaLama, Lemonade, vLLM, and Desktop custom model probes). Permits
 *   loopback (`localhost`, `127.0.0.0/8`, `::1`) and private LAN (`10/8`,
 *   `172.16/12`, `192.168/16`, Tailscale CGNAT, `.local`/`.lan`/`.home`), while
 *   STILL strictly blocking cloud metadata services, `0.0.0.0`/`::` confusion,
 *   link-local `169.254.0.0/16` & `fe80::/10`, multicast/broadcast, NAT64, and
 *   internal cloud suffixes (`.internal`, `.arpa`).
 */

export interface SsrfGuardOptions {
  /**
   * When true, permits localhost/loopback and RFC1918/LAN addresses for local
   * AI inference engines while still blocking cloud metadata, 0.0.0.0, link-local,
   * NAT64, and multicast/broadcast addresses. Defaults to false.
   */
  allowLoopbackAndLan?: boolean;
}

export interface EndpointValidationResult {
  ok: boolean;
  reason?: string;
  normalizedHostname?: string;
}

const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  '0.0.0.0',
  '::',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
]);

/**
 * Evaluates whether a hostname or IP literal should be blocked to prevent SSRF
 * and cloud instance metadata (IMDS) exfiltration.
 */
export function isBlockedSsrfHost(hostname: string, options?: SsrfGuardOptions): boolean {
  if (!hostname || typeof hostname !== 'string') return true;
  const allowLocal = options?.allowLoopbackAndLan === true;

  let host = hostname.toLowerCase().replace(/^\[|\]$/g, '').trim();
  // Strip trailing FQDN dot (e.g. "metadata.google.internal.")
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host) return true;

  // NAT64 well-known prefix (RFC 6052 / RFC 8215: 64:ff9b::/96 and 64:ff9b:1::/48)
  if (host.startsWith('64:ff9b:') || host.startsWith('64:ff9b::')) {
    return true;
  }

  // AWS EC2 IPv6 IMDS endpoint (fd00:ec2::254) — always blocked even on LAN
  if (host === 'fd00:ec2::254' || host.startsWith('fd00:ec2:')) {
    return true;
  }

  // IPv4-compatible IPv6 (e.g. ::127.0.0.1 or ::169.254.169.254)
  if (host.startsWith('::') && /^::\d+\.\d+\.\d+\.\d+$/.test(host)) {
    host = host.slice(2);
  }

  // Strip IPv4-mapped IPv6 prefix (e.g. ::ffff:127.0.0.1 or normalized ::ffff:a9fe:a9fe, ::ffff:0:...)
  if (host.startsWith('::ffff:0:')) {
    const mappedZero = host.slice(9);
    const hexMatch = mappedZero.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const high = parseInt(hexMatch[1], 16);
      const low = parseInt(hexMatch[2], 16);
      host = `${(high >>> 8) & 255}.${high & 255}.${(low >>> 8) & 255}.${low & 255}`;
    } else {
      host = mappedZero;
    }
  } else if (host.startsWith('::ffff:')) {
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

  if (ALWAYS_BLOCKED_HOSTNAMES.has(host)) {
    return true;
  }

  // Cloud/infrastructure internal DNS zones are always blocked
  if (host.endsWith('.internal') || host.endsWith('.arpa')) {
    return true;
  }

  // Loopback & local mDNS hostnames
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home')
  ) {
    return !allowLocal;
  }

  // Hexadecimal integer IPv4 (e.g. 0xa9fea9fe for 169.254.169.254)
  if (/^0x[0-9a-f]+$/i.test(host)) {
    const num = Number(host);
    if (!Number.isFinite(num) || num < 0 || num > 4294967295) return true;
    host = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }

  // Decimal integer-formatted IPv4 (e.g. 2130706433 for 127.0.0.1, 2852039166 for 169.254.169.254)
  if (/^\d+$/.test(host)) {
    const num = parseInt(host, 10);
    if (isNaN(num) || num < 0 || num > 4294967295) return true;
    host = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }

  // Dotted IPv4 checks (including octal-prefixed octets rejected unless canonical decimal)
  const ipv4Match = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4Match) {
    const octets = [ipv4Match[1], ipv4Match[2], ipv4Match[3], ipv4Match[4]];
    // Block ambiguous leading-zero octal notation (e.g. 0251.0376.0251.0376)
    if (octets.some(o => o.length > 1 && o.startsWith('0'))) {
      return true;
    }
    const [a, b, c, d] = octets.map(Number);
    if ([a, b, c, d].some(n => n > 255 || isNaN(n))) return true;

    // 0.0.0.0/8 ("this network" / Linux localhost confusion) — ALWAYS blocked
    if (a === 0) return true;
    // 169.254.0.0/16 (link-local / AWS, GCP, Azure cloud IMDS) — ALWAYS blocked
    if (a === 169 && b === 254) return true;
    // 100.100.100.200 (Alibaba Cloud IMDS) — ALWAYS blocked
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    // 192.0.0.0/24 (IETF protocol assignments), TEST-NETs, 6to4 relay, benchmarking — ALWAYS blocked
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 192 && b === 88 && c === 99) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast) — ALWAYS blocked
    if (a >= 224) return true;

    // Loopback & Private LAN / Tailscale CGNAT ranges — blocked unless allowLoopbackAndLan is true
    if (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return !allowLocal;
    }

    return false;
  }

  // L10: IPv6 prefix checks only for IPv6 literals (contains ':') — a DNS
  // name like fe80.example.com / fc.example.com is not an IPv6 address.
  if (host.includes(':')) {
    // S11: 6to4 (2002::/16) and Teredo (2001:0000::/32) embed an IPv4
    // address; block when the embedded address is itself blocked.
    const embedded = host.match(/^(?:2002|2001:0{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/i);
    if (embedded) {
      const high = parseInt(embedded[1], 16);
      const low = parseInt(embedded[2], 16);
      const ipv4 = `${(high >>> 8) & 255}.${high & 255}.${(low >>> 8) & 255}.${low & 255}`;
      if (isBlockedSsrfHost(ipv4, options)) return true;
    }
    const firstHextet = parseInt(host.split(':')[0] || '0', 16);
    // fe80::/10 link-local, ff00::/8 multicast — ALWAYS blocked
    if ((firstHextet >= 0xfe80 && firstHextet <= 0xfebf) || firstHextet >= 0xff00 || host === '::') {
      return true;
    }
    // fc00::/7 ULA
    if (host === '::1' || (firstHextet >= 0xfc00 && firstHextet <= 0xfdff)) {
      return !allowLocal;
    }
  }

  return false;
}

/**
 * Synchronous lexical validation of a full HTTP(S) upstream endpoint URL
 * against scheme smuggling, embedded credentials, cloud metadata IMDS
 * targets, and SSRF host rules. This is the lexical half of
 * `validateUpstreamHttpEndpoint`: it never resolves DNS, so a hostname
 * that passes here can still resolve to a blocked address at connect
 * time. Use it only where the caller cannot await (CLI arg parsing,
 * webhook registration); every async fetch path must use the DNS-aware
 * `validateUpstreamHttpEndpoint` instead.
 */
export function validateUpstreamHttpEndpointLexical(
  endpointUrl: string,
  options?: SsrfGuardOptions
): EndpointValidationResult {
  if (!endpointUrl || typeof endpointUrl !== 'string' || !endpointUrl.trim()) {
    return { ok: false, reason: 'Endpoint URL must be a non-empty string' };
  }

  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    return { ok: false, reason: 'Invalid endpoint URL syntax' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `Unsupported URL protocol "${parsed.protocol}" (only http: and https: are permitted)`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: 'Embedded URL credentials (user:pass@host) are not permitted in upstream endpoints',
    };
  }

  const normalizedHostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').trim();
  if (isBlockedSsrfHost(normalizedHostname, options)) {
    return {
      ok: false,
      reason: `Blocked SSRF or cloud metadata target host: "${parsed.hostname}"`,
      normalizedHostname,
    };
  }

  return { ok: true, normalizedHostname };
}

function isIpLiteralHostname(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

/**
 * Validates a full HTTP(S) upstream endpoint URL against scheme smuggling,
 * embedded credentials, cloud metadata IMDS targets, and SSRF host rules.
 *
 * DNS-aware (audit M7): after the lexical check passes, the hostname is
 * resolved with `node:dns/promises` and EVERY resolved address is checked
 * against the same blocklist, so a DNS name answering a metadata address
 * (e.g. `attacker.example.com` -> `169.254.169.254`) is refused. IP
 * literals skip the DNS step — the lexical check already decides them
 * completely. DNS failures fail closed: an unresolvable or
 * unresolvable-in-this-environment hostname is refused rather than
 * fetched, and so is a hostname whose resolver is unavailable.
 *
 * Residual, stated plainly: this narrows but does NOT eliminate the
 * DNS-rebinding TOCTOU. The name is resolved again by fetch at connect
 * time, so a hostile resolver could answer the check with a benign
 * address and the connection with a metadata one. Fully closing the race
 * requires pinning the validated address at connect time (e.g. an undici
 * Agent with a lookup hook); that is follow-up work, not done here.
 */
const dnsValidationCache = new Map<string, { result: EndpointValidationResult; expiresAtMs: number }>();
function allowLocalKey(options?: SsrfGuardOptions): string {
  return options?.allowLoopbackAndLan ? 'lan' : 'public';
}
function cacheDnsResult(key: string, result: EndpointValidationResult): EndpointValidationResult {
  if (dnsValidationCache.size >= 256) {
    const oldest = dnsValidationCache.keys().next().value;
    if (oldest !== undefined) dnsValidationCache.delete(oldest);
  }
  dnsValidationCache.set(key, { result, expiresAtMs: Date.now() + 10_000 });
  return result;
}

export async function validateUpstreamHttpEndpoint(
  endpointUrl: string,
  options?: SsrfGuardOptions
): Promise<EndpointValidationResult> {
  const lexical = validateUpstreamHttpEndpointLexical(endpointUrl, options);
  if (!lexical.ok || !lexical.normalizedHostname) {
    return lexical;
  }

  const host = lexical.normalizedHostname;
  // IP literals are fully decided by the lexical check; there is nothing
  // for DNS to add (and `lookup` on a literal would just echo it back).
  if (isIpLiteralHostname(host)) {
    return lexical;
  }

  let lookup: (typeof import('node:dns/promises'))['lookup'];
  try {
    // Dynamic import: this module keeps no static `node:*` import so the
    // lexical checks stay bundle-safe for client graphs (see header).
    ({ lookup } = await import('node:dns/promises'));
  } catch {
    return {
      ok: false,
      reason: `DNS resolution unavailable for upstream host "${host}"; refusing to fetch`,
      normalizedHostname: host,
    };
  }

  const cacheKey = `${allowLocalKey(options)}:${host}`;
  const cachedDns = dnsValidationCache.get(cacheKey);
  if (cachedDns && cachedDns.expiresAtMs > Date.now()) {
    return cachedDns.result;
  }
  let records: Array<{ address: string }>;
  try {
    records = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DNS lookup timeout')), 3000)
      ),
    ]);
  } catch {
    return {
      ok: false,
      reason: `DNS resolution failed for upstream host "${host}"; refusing to fetch`,
      normalizedHostname: host,
    };
  }
  if (!records || records.length === 0) {
    return {
      ok: false,
      reason: `Upstream host "${host}" resolves to no addresses; refusing to fetch`,
      normalizedHostname: host,
    };
  }

  for (const record of records) {
    if (isBlockedSsrfHost(record.address, options)) {
      return cacheDnsResult(cacheKey, {
        ok: false,
        reason:
          `Blocked SSRF or cloud metadata target host: "${host}" ` +
          `resolves to blocked address ${record.address}`,
        normalizedHostname: host,
      });
    }
  }

  return cacheDnsResult(cacheKey, lexical);
}

/**
 * Convenience boolean check for local/LAN engine endpoints: returns `true` when
 * the URL is malformed, uses a non-HTTP(S) scheme, embeds credentials, or points
 * to a blocked cloud metadata / `0.0.0.0` / link-local / multicast address.
 * Lexical only (see `validateUpstreamHttpEndpointLexical`): DNS names are
 * checked by spelling, not by resolution.
 */
export function isBlockedMetadataOrInvalidHost(endpointUrl: string): boolean {
  return !validateUpstreamHttpEndpointLexical(endpointUrl, { allowLoopbackAndLan: true }).ok;
}
