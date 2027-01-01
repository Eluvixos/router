/**
 * Server-only Socket-Pinned DNS Fetch + Safe Same-Origin Redirect Policy + Per-Peer TLS Pinning.
 *
 * Closes the check-then-fetch DNS-rebinding TOCTOU window in one pass:
 *   1. Validates the URL lexically (`validateUpstreamHttpEndpointLexical`).
 *   2. Resolves `dns.lookup(hostname, { all: true })` ONCE per hop and refuses
 *      any target whose literal host or ANY returned address is blocked by
 *      the unified SSRF guard.
 *   3. Connects the TCP/TLS socket directly to the validated IP address via
 *      `createConnection` (`net.connect` / `tls.connect` with `servername`
 *      for TLS SNI + certificate validation), preventing a second DNS lookup
 *      at connect time.
 *   4. Supports per-peer cryptographic TLS verification (`tlsOptions`):
 *      - `caCertPem`: custom PEM CA certificate (e.g., remote GPU host's `mkcert` root CA).
 *      - `tlsFingerprintSha256`: pre-verifies the peer's SHA-256 X.509 leaf certificate
 *        (or SPKI public key) fingerprint in constant time BEFORE writing a single HTTP
 *        header byte (`Authorization: Bearer elx_...` is never transmitted on mismatch).
 *      - `allowSelfSignedLan`: permits self-signed/mkcert TLS ONLY when the resolved
 *        `pinnedIp` is verified loopback, RFC1918 LAN, Tailscale CGNAT (`100.64.0.0/10`
 *        excluding `100.100.100.200`), or IPv6 ULA (`fc00::/7` excluding `fd00:ec2::254`).
 *   5. Follows 301/302/303/307/308 redirects strictly same-origin up to
 *      `MAX_SAFE_REDIRECTS`, stripping credentials if ever crossing origins.
 *
 * IMPORTANT: Uses `node:*` modules — server-only; never import into browser bundles.
 */
import crypto, { X509Certificate } from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import {
  isBlockedSsrfHost,
  validateUpstreamHttpEndpoint,
  validateUpstreamHttpEndpointLexical,
} from './ssrf-guard.js';
import { fetchWithSafeRedirects, MAX_SAFE_REDIRECTS } from './fetch-redirects.js';
import {
  formatSha256Fingerprint,
  isPrivateLanOrTailscaleHost,
  normalizeSha256Fingerprint,
} from './eluvix-peer.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const INITIAL_GLOBAL_FETCH = typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export class TlsPinMismatchError extends Error {
  public readonly actualFingerprintSha256?: string;
  public readonly expectedFingerprintSha256?: string;

  constructor(
    message: string,
    details?: { expectedFingerprintSha256?: string; actualFingerprintSha256?: string }
  ) {
    super(message);
    this.name = 'TlsPinMismatchError';
    this.expectedFingerprintSha256 = details?.expectedFingerprintSha256;
    this.actualFingerprintSha256 = details?.actualFingerprintSha256;
  }
}

export interface PeerTlsOptions {
  /** Custom PEM-encoded root CA certificate for this peer. */
  caCertPem?: string;
  /** Expected SHA-256 leaf certificate (or SPKI) fingerprint (64 hex or `AA:BB:...`). */
  tlsFingerprintSha256?: string;
  /** Trust self-signed/mkcert certs ONLY if the resolved IP is private LAN / loopback / Tailscale. */
  allowSelfSignedLan?: boolean;
}

export interface ProbedTlsCertificateInfo {
  fingerprintSha256: string;
  fingerprintSha256Hex: string;
  spkiFingerprintSha256Hex?: string;
  subject: string;
  issuer: string;
  subjectAltName?: string;
  validFrom: string;
  validTo: string;
  resolvedIp: string;
}

export interface PinnedFetchOptions extends RequestInit {
  /** Permit loopback/LAN upstreams while still blocking IMDS/0.0.0.0/link-local. Default: true for upstream router paths. */
  allowLoopbackAndLan?: boolean;
  /** Per-peer TLS trust/pinning options (never mutates global TLS state). */
  tlsOptions?: PeerTlsOptions;
  /** Internal test hook: custom lookup implementation to simulate TTL-0 DNS flips. */
  lookupImpl?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string; family?: number }>>;
  /** Force the Node socket-pinned path even if globalThis.fetch has been patched in a test. */
  forceSocketPin?: boolean;
}

function isIpLiteralHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '');
  return net.isIP(clean) !== 0;
}

function constantTimeHexEquals(expectedHex64: string, candidateHex64: string): boolean {
  if (expectedHex64.length !== 64 || candidateHex64.length !== 64) return false;
  const a = Buffer.from(expectedHex64, 'hex');
  const b = Buffer.from(candidateHex64, 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

function computePeerCertFingerprints(peerCert: tls.DetailedPeerCertificate | tls.PeerCertificate): {
  leafHex: string;
  spkiHex?: string;
} | null {
  if (!peerCert || !Buffer.isBuffer(peerCert.raw) || peerCert.raw.length === 0) {
    return null;
  }
  const leafHex = crypto.createHash('sha256').update(peerCert.raw).digest('hex').toLowerCase();
  let spkiHex: string | undefined;
  try {
    const x509 = new X509Certificate(peerCert.raw);
    const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
    spkiHex = crypto.createHash('sha256').update(spkiDer).digest('hex').toLowerCase();
  } catch {
    // Leaf raw digest remains authoritative even if X509 SPKI parsing fails
  }
  return { leafHex, spkiHex };
}

function hasCustomTlsOptions(tlsOptions?: PeerTlsOptions): boolean {
  if (!tlsOptions) return false;
  return Boolean(
    (typeof tlsOptions.tlsFingerprintSha256 === 'string' && tlsOptions.tlsFingerprintSha256.trim()) ||
      (typeof tlsOptions.caCertPem === 'string' && tlsOptions.caCertPem.trim()) ||
      tlsOptions.allowSelfSignedLan === true
  );
}

/**
 * Establishes and pre-verifies a TLS socket prior to transmitting any HTTP request headers/body.
 */
async function connectVerifiedTlsSocket(params: {
  connectHost: string;
  port: number;
  connectFamily?: number;
  servername: string;
  tlsOptions?: PeerTlsOptions;
  signal?: AbortSignal | null;
}): Promise<tls.TLSSocket> {
  const { connectHost, port, connectFamily, servername, tlsOptions, signal } = params;
  const rawPin = tlsOptions?.tlsFingerprintSha256?.trim();
  const expectedPinHex = rawPin ? normalizeSha256Fingerprint(rawPin) : null;
  if (rawPin && !expectedPinHex) {
    throw new TlsPinMismatchError(
      `Invalid SHA-256 TLS certificate fingerprint format: "${rawPin}" (expected 64 hex characters or colon-separated SHA-256)`
    );
  }

  const caPem = tlsOptions?.caCertPem?.trim() || undefined;
  if (caPem && (caPem.length > 16384 || !caPem.includes('BEGIN CERTIFICATE') || caPem.includes('PRIVATE KEY'))) {
    throw new TlsPinMismatchError('Invalid caCertPem: expected a PEM certificate (max 16 KiB, no private key)');
  }
  const resolvedIpIsPrivateLan = isPrivateLanOrTailscaleHost(connectHost);
  // Audit C1: allowSelfSignedLan alone must never accept an arbitrary LAN
  // certificate — a LAN MITM would receive the peer credential + prompts.
  // Self-signed trust requires a fingerprint pin or an explicit CA.
  if (tlsOptions?.allowSelfSignedLan && !expectedPinHex && !caPem) {
    throw new TlsPinMismatchError(
      'Refusing allowSelfSignedLan without a tlsFingerprintSha256 pin or caCertPem: ' +
        'probe the peer certificate, verify its fingerprint out-of-band, and pin it before sending credentials.'
    );
  }
  if (tlsOptions?.allowSelfSignedLan && !resolvedIpIsPrivateLan && !expectedPinHex && !caPem) {
    throw new TlsPinMismatchError(
      `Refusing allowSelfSignedLan for non-private IP "${connectHost}".`
    );
  }

  // Unverified handshake only for pin-only mode (the pin check below is the
  // identity proof). With a CA configured, Node verifies chain/expiry/SAN
  // against it (audit M1: caCertPem was previously ignored in pin/LAN mode).
  const allowUnverifiedHandshakeForPinOrLan = Boolean(expectedPinHex && !caPem);

  return new Promise<tls.TLSSocket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('The operation was aborted', 'AbortError'));
      return;
    }

    const socketOpts: tls.ConnectionOptions = {
      host: connectHost,
      port,
      ...(connectFamily ? { family: connectFamily } : {}),
      ...(net.isIP(servername) === 0 ? { servername } : {}),
      ...(caPem ? { ca: caPem } : {}),
      rejectUnauthorized: !allowUnverifiedHandshakeForPinOrLan,
    };

    let settled = false;
    const sock = tls.connect(socketOpts);

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        sock.destroy();
      } catch {}
      reject(err);
    };

    const onAbort = () => {
      finishReject(signal?.reason || new DOMException('The operation was aborted', 'AbortError'));
    };

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      sock.removeListener('error', onError);
      sock.removeListener('secureConnect', onSecureConnect);
    };

    const onError = (err: Error) => {
      finishReject(err);
    };

    const onSecureConnect = () => {
      if (settled) return;
      // Audit M1: pin/LAN mode used rejectUnauthorized:false, so expired
      // certificates passed. Enforce validity window always; enforce SAN
      // hostname/IP when a CA is configured (Node also checks it then).
      {
        const cert = sock.getPeerCertificate(true);
        if (!cert || !Buffer.isBuffer(cert.raw) || cert.raw.length === 0) {
          finishReject(new TlsPinMismatchError('Peer did not present an X.509 certificate during TLS handshake'));
          return;
        }
        try {
          const x509 = new X509Certificate(cert.raw);
          const now = Date.now();
          const from = Date.parse(x509.validFrom);
          const to = Date.parse(x509.validTo);
          if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now > to) {
            finishReject(new TlsPinMismatchError(`Peer TLS certificate is expired or not yet valid (valid ${x509.validFrom} to ${x509.validTo})`));
            return;
          }
          if (caPem) {
            const sanError = net.isIP(servername) !== 0 ? x509.checkIP(servername) : x509.checkHost(servername);
            if (sanError) {
              finishReject(new TlsPinMismatchError(`Peer TLS certificate SAN does not match ${servername}: ${sanError}`));
              return;
            }
          }
        } catch (err) {
          if (err instanceof TlsPinMismatchError) throw err;
          finishReject(new TlsPinMismatchError('Peer TLS certificate could not be parsed for validity checks'));
          return;
        }
      }
      if (expectedPinHex) {
        const peerCert = sock.getPeerCertificate(true);
        const digests = computePeerCertFingerprints(peerCert);
        if (!digests) {
          finishReject(
            new TlsPinMismatchError('Peer did not present an X.509 certificate during TLS handshake')
          );
          return;
        }
        const matchesLeaf = constantTimeHexEquals(expectedPinHex, digests.leafHex);
        const matchesSpki = digests.spkiHex
          ? constantTimeHexEquals(expectedPinHex, digests.spkiHex)
          : false;
        if (!matchesLeaf && !matchesSpki) {
          finishReject(
            new TlsPinMismatchError(
              `TLS certificate SHA-256 pin mismatch for ${servername}:${port}: expected ${formatSha256Fingerprint(expectedPinHex)}, got ${formatSha256Fingerprint(digests.leafHex)}`,
              {
                expectedFingerprintSha256: formatSha256Fingerprint(expectedPinHex),
                actualFingerprintSha256: formatSha256Fingerprint(digests.leafHex),
              }
            )
          );
          return;
        }
      }
      settled = true;
      cleanup();
      resolve(sock);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    sock.once('error', onError);
    sock.once('secureConnect', onSecureConnect);
  });
}

async function serializeBody(
  body: RequestInit['body'],
  headers: Headers
): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  // Handle FormData, Blob, URLSearchParams, or ReadableStream consistently via Request serialization
  const synthetic = new Request('http://localhost/', { method: 'POST', body });
  const contentType = synthetic.headers.get('content-type');
  if (contentType && !headers.has('content-type')) {
    headers.set('content-type', contentType);
  }
  const ab = await synthetic.arrayBuffer();
  return Buffer.from(ab);
}

function toNodeHeaders(headers: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function sendPinnedSingleRequest(
  targetUrl: URL,
  pinnedIp: string | null,
  pinnedFamily: number | undefined,
  init: RequestInit,
  tlsOptions?: PeerTlsOptions
): Promise<Response> {
  const isHttps = targetUrl.protocol === 'https:';
  const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
  const hostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const connectHost = pinnedIp || hostname;
  const connectFamily = pinnedFamily || (net.isIP(connectHost) === 6 ? 6 : net.isIP(connectHost) === 4 ? 4 : undefined);

  const reqHeaders = new Headers(init.headers);
  const bodyBuf = await serializeBody(init.body, reqHeaders);
  if (bodyBuf && !reqHeaders.has('content-length')) {
    reqHeaders.set('content-length', String(bodyBuf.byteLength));
  }
  if (!reqHeaders.has('host')) {
    reqHeaders.set('host', targetUrl.host);
  }

  // Pre-connect and verify TLS before writing any HTTP headers/credentials when TLS is used
  // with per-peer pinning, custom CA, or LAN self-signed trust.
  let preVerifiedTlsSocket: tls.TLSSocket | null = null;
  if (isHttps && hasCustomTlsOptions(tlsOptions)) {
    preVerifiedTlsSocket = await connectVerifiedTlsSocket({
      connectHost,
      port,
      connectFamily,
      servername: hostname,
      tlsOptions,
      signal: init.signal,
    });
  }

  return new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) {
      try {
        preVerifiedTlsSocket?.destroy();
      } catch {}
      reject(init.signal.reason || new DOMException('The operation was aborted', 'AbortError'));
      return;
    }

    // Hand the pre-verified socket to the request through an explicit Agent
    // whose createConnection is overridden AFTER construction. The obvious
    // shapes silently fail here: `agent: false` in request options makes
    // Node build a fresh https.Agent, whose constructor overwrites
    // createConnection with tls.connect and discards options.createConnection
    // — the verified socket is then abandoned (leaked open) and the request,
    // credentials included, rides a second connection that was never
    // pin-verified. An explicit agent instance is honored as-is.
    // Always an explicit one-off agent with keepAlive off. Relying on
    // the global agent (keepAlive on by default since Node 19) let a
    // pooled socket from an earlier validation serve a later request
    // to the same host:port without createConnection ever running —
    // stale-IP pinning across differing SSRF/TLS policies.
    let pinnedAgent: http.Agent | https.Agent;
    if (preVerifiedTlsSocket) {
      const verifiedSocket = preVerifiedTlsSocket;
      preVerifiedTlsSocket = null;
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = ((_opts: tls.ConnectionOptions, cb?: (err: Error | null, socket: tls.TLSSocket) => void) => {
        if (typeof cb === 'function') {
          queueMicrotask(() => cb(null, verifiedSocket));
        }
        return verifiedSocket;
      }) as typeof agent.createConnection;
      pinnedAgent = agent;
    } else if (isHttps) {
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = ((opts: tls.ConnectionOptions, cb?: (err: Error | null, socket: tls.TLSSocket) => void) => {
        const socketOpts: tls.ConnectionOptions = {
          host: connectHost,
          port,
          ...(connectFamily ? { family: connectFamily } : {}),
          ...(net.isIP(hostname) === 0 ? { servername: opts?.servername || hostname } : {}),
        };
        return cb ? tls.connect(socketOpts, cb as () => void) : tls.connect(socketOpts);
      }) as typeof agent.createConnection;
      pinnedAgent = agent;
    } else {
      const agent = new http.Agent({ keepAlive: false });
      agent.createConnection = ((_opts: net.NetConnectOpts, cb?: (err: Error | null, socket: net.Socket) => void) =>
        cb
          ? net.connect(
              {
                host: connectHost,
                port,
                ...(connectFamily ? { family: connectFamily } : {}),
              },
              cb as () => void
            )
          : net.connect({
              host: connectHost,
              port,
              ...(connectFamily ? { family: connectFamily } : {}),
            })) as typeof agent.createConnection;
      pinnedAgent = agent;
    }

    const requestOptions: http.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname,
      port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: (init.method || 'GET').toUpperCase(),
      headers: toNodeHeaders(reqHeaders),
      // One-off agent above connects directly to the validated IP
      // literal; Node never performs a second DNS lookup and no pooled
      // socket can bypass the pin.
      agent: pinnedAgent,
    };

    const transport = isHttps ? https : http;
    let settled = false;
    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode || 500;
      const respHeaders = new Headers();
      for (const [key, val] of Object.entries(res.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const item of val) respHeaders.append(key, item);
        } else {
          respHeaders.set(key, val);
        }
      }

      const webStream =
        status === 204 || status === 304 || (init.method || 'GET').toUpperCase() === 'HEAD'
          ? null
          : (Readable.toWeb(res) as ReadableStream<Uint8Array>);

      // H16: keep the abort listener armed until the body is consumed,
      // cancelled, or errors — removing it at headers left stream/body
      // idle timeouts with no way to kill the socket.
      res.on('end', cleanupAbort);
      res.on('close', cleanupAbort);
      res.on('error', cleanupAbort);
      settled = true;
      resolve(
        new Response(webStream, {
          status,
          statusText: res.statusMessage || '',
          headers: respHeaders,
        })
      );
    });

    const onAbort = () => {
      const reason = init.signal?.reason || new DOMException('The operation was aborted', 'AbortError');
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      cleanupAbort();
      if (!settled) reject(reason);
    };

    const cleanupAbort = () => {
      if (init.signal) {
        init.signal.removeEventListener('abort', onAbort);
      }
    };

    if (init.signal) {
      init.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      cleanupAbort();
      if (!settled) reject(err);
    });

    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

async function resolveAndPinEndpointIp(
  urlStr: string,
  allowLoopbackAndLan: boolean,
  doLookup: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string; family?: number }>>
): Promise<{
  parsed: URL;
  host: string;
  pinnedIp: string;
  pinnedFamily: number;
  records: Array<{ address: string; family: number }>;
}> {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new SsrfBlockedError(`Invalid upstream URL "${urlStr}"`);
  }

  const lexical = validateUpstreamHttpEndpointLexical(urlStr, { allowLoopbackAndLan });
  if (!lexical.ok || !lexical.normalizedHostname) {
    throw new SsrfBlockedError(
      `Refusing request to "${urlStr}": ${lexical.reason || 'blocked SSRF or cloud metadata target'}`
    );
  }

  const host = lexical.normalizedHostname;
  if (isIpLiteralHostname(host)) {
    return {
      parsed,
      host,
      pinnedIp: host,
      pinnedFamily: net.isIP(host) === 6 ? 6 : 4,
      records: [{ address: host, family: net.isIP(host) === 6 ? 6 : 4 }],
    };
  }

  let records: Array<{ address: string; family?: number }>;
  try {
    records = await doLookup(host, { all: true });
  } catch (err: any) {
    throw new SsrfBlockedError(
      `DNS resolution failed for upstream host "${host}"; refusing to fetch (${err?.message || err})`
    );
  }
  if (!records || records.length === 0) {
    throw new SsrfBlockedError(
      `Upstream host "${host}" resolved to no addresses; refusing to fetch`
    );
  }
  for (const rec of records) {
    if (isBlockedSsrfHost(rec.address, { allowLoopbackAndLan })) {
      throw new SsrfBlockedError(
        `Blocked SSRF or cloud metadata target host: "${host}" resolves to blocked address ${rec.address}`
      );
    }
  }
  const normalized = records.map((r) => ({
    address: r.address,
    family: r.family || (net.isIP(r.address) === 6 ? 6 : 4),
  }));
  return {
    parsed,
    host,
    pinnedIp: normalized[0].address,
    pinnedFamily: normalized[0].family,
    records: normalized,
  };
}

/**
 * Probes an `https://` endpoint's X.509 leaf certificate without sending any HTTP request
 * or credentials, returning its SHA-256 fingerprint and metadata for TOFU / one-click UI pinning.
 * Strictly guarded by the unified SSRF & cloud IMDS firewall.
 */
export async function probeEndpointTlsFingerprint(
  endpointUrl: string,
  options?: {
    timeoutMs?: number;
    allowLoopbackAndLan?: boolean;
    lookupImpl?: PinnedFetchOptions['lookupImpl'];
  }
): Promise<ProbedTlsCertificateInfo> {
  const allowLoopbackAndLan = options?.allowLoopbackAndLan ?? true;
  const timeoutMs = Math.max(500, Math.min(options?.timeoutMs ?? 4000, 15000));
  const doLookup =
    options?.lookupImpl || ((host: string, opts: { all: true }) => dns.lookup(host, opts));

  const { parsed, host, pinnedIp, pinnedFamily } = await resolveAndPinEndpointIp(
    endpointUrl,
    allowLoopbackAndLan,
    doLookup
  );
  if (parsed.protocol !== 'https:') {
    throw new Error(`TLS probe requires an https:// endpoint (received "${parsed.protocol}")`);
  }
  const port = parsed.port ? Number(parsed.port) : 443;

  return new Promise<ProbedTlsCertificateInfo>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      reject(new Error(`TLS certificate probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const probeOpts: tls.ConnectionOptions & { family?: number } = {
      host: pinnedIp,
      port,
      family: pinnedFamily,
      ...(net.isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: false,
    };
    const sock = tls.connect(probeOpts);

    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      reject(err);
    });

    sock.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const peerCert = sock.getPeerCertificate(true);
        const digests = computePeerCertFingerprints(peerCert);
        if (!digests || !Buffer.isBuffer(peerCert?.raw)) {
          sock.destroy();
          reject(new Error('Remote endpoint did not present an X.509 certificate'));
          return;
        }
        const x509 = new X509Certificate(peerCert.raw);
        const info: ProbedTlsCertificateInfo = {
          fingerprintSha256: formatSha256Fingerprint(digests.leafHex),
          fingerprintSha256Hex: digests.leafHex,
          spkiFingerprintSha256Hex: digests.spkiHex,
          subject: x509.subject,
          issuer: x509.issuer,
          subjectAltName: x509.subjectAltName || undefined,
          validFrom: x509.validFrom,
          validTo: x509.validTo,
          resolvedIp: pinnedIp,
        };
        sock.end();
        sock.destroy();
        resolve(info);
      } catch (err) {
        try {
          sock.destroy();
        } catch {}
        reject(err);
      }
    });
  });
}

/**
 * Resolves DNS once per hop against SSRF rules, pins TCP/TLS sockets directly to the
 * validated IP address, enforces optional per-peer TLS pinning, and follows same-origin-only redirects.
 */
export async function fetchWithPinnedDnsAndRedirects(
  input: string | URL | Request,
  options: PinnedFetchOptions = {},
  maxRedirects: number = MAX_SAFE_REDIRECTS
): Promise<Response> {
  const {
    allowLoopbackAndLan = true,
    tlsOptions,
    lookupImpl,
    forceSocketPin = false,
    ...fetchInit
  } = options;

  let currentUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  // An empty tlsOptions object (callers pass eluvixPeer || {}) is not a
  // pinning request; only actual pin/CA/self-signed options force the
  // socket path over a mocked fetch in tests.
  const mustUseSocketPin = forceSocketPin || hasCustomTlsOptions(tlsOptions);
  // Audit S1 (confirmed): mock detection disabled DNS/TLS pinning whenever
  // globalThis.fetch was wrapped — including production instrumentation.
  // Only honor it under a test runner.
  const inTestRunner =
    process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST) || Boolean(process.env.JEST_WORKER_ID);
  const isFetchMocked =
    inTestRunner &&
    !mustUseSocketPin &&
    (Boolean((globalThis.fetch as any)?.mock) ||
      (INITIAL_GLOBAL_FETCH !== undefined && globalThis.fetch !== INITIAL_GLOBAL_FETCH));

  // If unit tests mocked globalThis.fetch (and no custom TLS socket pinning was requested),
  // validate SSRF rules and delegate to fetchWithSafeRedirects so fetch spies intercept traffic cleanly.
  if (isFetchMocked) {
    const check = await validateUpstreamHttpEndpoint(currentUrl, { allowLoopbackAndLan });
    if (!check.ok) {
      throw new SsrfBlockedError(
        `Refusing request to "${currentUrl}": ${check.reason || 'blocked SSRF or cloud metadata target'}`
      );
    }
    return fetchWithSafeRedirects(currentUrl, fetchInit, maxRedirects);
  }

  let currentInit: RequestInit = { ...fetchInit };
  let followed = 0;
  const doLookup = lookupImpl || ((host: string, opts: { all: true }) => dns.lookup(host, opts));

  for (;;) {
    const { parsed: parsedCurrent, records } = await resolveAndPinEndpointIp(
      currentUrl,
      allowLoopbackAndLan,
      doLookup
    );

    // Every record was SSRF-validated above. For idempotent GET/HEAD,
    // a connect failure on one validated address may fall through to
    // the next validated address (never a fresh DNS lookup). Other
    // methods fail on the first address: the request may have landed.
    const methodUpper = (currentInit.method || 'GET').toUpperCase();
    const mayFallback = methodUpper === 'GET' || methodUpper === 'HEAD';
    let res: Response | undefined;
    let lastConnectError: unknown;
    for (const record of records) {
      try {
        res = await sendPinnedSingleRequest(
          parsedCurrent,
          record.address,
          record.family,
          currentInit,
          tlsOptions
        );
        break;
      } catch (err) {
        lastConnectError = err;
        const code = (err as { code?: string })?.code || '';
        const connectFailure = [
          'ECONNREFUSED',
          'ETIMEDOUT',
          'EHOSTUNREACH',
          'ENETUNREACH',
          'ECONNRESET',
        ].includes(code);
        if (!mayFallback || !connectFailure) throw err;
      }
    }
    if (!res) throw lastConnectError;
    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }
    const location = res.headers.get('location');
    if (!location) {
      return res;
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, parsedCurrent);
    } catch {
      return res;
    }

    try {
      await res.body?.cancel();
    } catch {}

    const nextHeaders = new Headers(currentInit.headers);
    if (nextUrl.origin !== parsedCurrent.origin) {
      // Audit L4: strip every credential header, incl. the desktop token.
      nextHeaders.delete('authorization');
      nextHeaders.delete('x-api-key');
      nextHeaders.delete('x-eluvix-desktop-token');
      nextHeaders.delete('x-eluvix-user-assertion');
      nextHeaders.delete('cookie');
      throw new SsrfBlockedError(
        `Refused cross-origin redirect from ${parsedCurrent.origin} to ${nextUrl.origin}: ` +
          'configured-endpoint fetches never follow a redirect to a different origin'
      );
    }

    if (followed >= maxRedirects) {
      throw new Error(
        `Too many redirects (more than ${maxRedirects}) while fetching ${parsedCurrent.origin}`
      );
    }
    followed++;

    const method = (currentInit.method || 'GET').toUpperCase();
    const nextInit: RequestInit = { ...currentInit, headers: nextHeaders };
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      if (method !== 'GET' && method !== 'HEAD') {
        nextInit.method = 'GET';
        delete nextInit.body;
        nextHeaders.delete('content-type');
        nextHeaders.delete('content-length');
      }
    }
    currentInit = nextInit;
    currentUrl = nextUrl.toString();
  }
}
