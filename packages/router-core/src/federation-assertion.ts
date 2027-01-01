/**
 * Signed per-user federation assertions (audit H5).
 *
 * Problem: federated inbound traffic arrives under a single peer
 * credential, so every remote user collapsed to that key's identity
 * (often 'default'). The stopgap was to deny peer traffic shared
 * memory + semantic cache entirely.
 *
 * Fix: the sending instance, which authenticated its local user,
 * attaches a short-lived HMAC-SHA256 assertion naming that user:
 *
 *   x-eluvix-user-assertion: v1.<base64url(payload)>.<base64url(sig)>
 *   payload = { iss, aud, sub, scopes, iat, exp, nonce, hops }
 *   sig     = HMAC-SHA256(derivedKey, "v1." + base64url(payload))
 *   derivedKey = HMAC-SHA256(peerCredential,
 *                  "eluvix-federation-assertion-v1")
 *
 * Trust model (unchanged, now attributable): whoever holds the peer
 * credential can assert users — that is what a peer credential means.
 * What changes: the receiving side can scope memory/cache/budgets to
 * `fed:<iss>:<sub>` instead of collapsing everyone, can audit who the
 * peer claimed, and can reject assertions that are expired, replayed,
 * for another audience, or wider than the peer key's own scopes.
 *
 * Server-only (node:crypto); never import into browser bundles.
 * The identical copy in Eluvixos/eluvix packages/eluvix-core must be
 * kept in sync until the shared package exists.
 */
import crypto from 'node:crypto';

export const FEDERATION_ASSERTION_HEADER = 'x-eluvix-user-assertion';
export const FEDERATION_ASSERTION_VERSION = 'v1';
/** Default audience when the operator has not named the peer. */
export const DEFAULT_FEDERATION_AUDIENCE = 'eluvix-peer';
export const MAX_ASSERTION_TTL_SECONDS = 300;
export const DEFAULT_ASSERTION_TTL_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 30;
const MAX_ASSERTION_BYTES = 4096;
const MAX_REPLAY_ENTRIES = 4096;

export interface FederationAssertionPayload {
  /** Sending instance id. */
  iss: string;
  /** Intended receiving peer (operator-named; prevents cross-peer replay). */
  aud: string;
  /** Authenticated user id on the sending instance. */
  sub: string;
  /** Scopes the sender claims; receiver intersects with the key's scopes. */
  scopes: string[];
  iat: number;
  exp: number;
  nonce: string;
  hops: number;
}

export type FederationAssertionVerdict =
  | { ok: true; payload: FederationAssertionPayload; federatedUserId: string }
  | { ok: false; reason: string };

const SAFE_ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const SAFE_SCOPE = /^[A-Za-z0-9._:*-]{1,64}$/;

function derivedKey(peerCredential: string): Buffer {
  return crypto
    .createHmac('sha256', peerCredential)
    .update('eluvix-federation-assertion-v1')
    .digest();
}

function sign(peerCredential: string, signingInput: string): Buffer {
  return crypto.createHmac('sha256', derivedKey(peerCredential)).update(signingInput).digest();
}

export function mintFederationAssertion(input: {
  peerCredential: string;
  issuerInstanceId: string;
  audience?: string;
  userId: string;
  scopes?: string[];
  hops?: number;
  ttlSeconds?: number;
  nowMs?: number;
  nonce?: string;
}): string | null {
  const credential = (input.peerCredential || '').trim();
  const sub = (input.userId || '').trim();
  const iss = (input.issuerInstanceId || '').trim();
  // Never assert the shared/anonymous partition or a malformed id:
  // absence of an assertion is the honest signal for those callers.
  if (!credential || !sub || sub === 'default' || !SAFE_ID.test(sub)) return null;
  if (!iss || !SAFE_ID.test(iss)) return null;
  const aud = (input.audience || DEFAULT_FEDERATION_AUDIENCE).trim();
  if (!SAFE_ID.test(aud)) return null;
  const ttl = Math.max(
    10,
    Math.min(MAX_ASSERTION_TTL_SECONDS, Math.floor(input.ttlSeconds ?? DEFAULT_ASSERTION_TTL_SECONDS))
  );
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const payload: FederationAssertionPayload = {
    iss,
    aud,
    sub,
    scopes: [...new Set((input.scopes ?? []).filter((s) => SAFE_SCOPE.test(s)))].slice(0, 32),
    iat: nowSec,
    exp: nowSec + ttl,
    nonce: input.nonce || crypto.randomBytes(16).toString('base64url'),
    hops: Math.max(0, Math.min(1000, Math.floor(input.hops ?? 0))),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${FEDERATION_ASSERTION_VERSION}.${encoded}`;
  return `${signingInput}.${sign(credential, signingInput).toString('base64url')}`;
}

// Bounded in-memory replay cache: nonce -> exp (unix seconds).
const seenNonces = new Map<string, number>();

export function resetFederationAssertionReplayCacheForTests(): void {
  seenNonces.clear();
}

function rememberNonce(nonce: string, exp: number, nowSec: number): boolean {
  for (const [n, e] of seenNonces) {
    if (e < nowSec) seenNonces.delete(n);
  }
  if (seenNonces.has(nonce)) return false;
  if (seenNonces.size >= MAX_REPLAY_ENTRIES) {
    // Fail closed rather than evicting live nonces under flood.
    return false;
  }
  seenNonces.set(nonce, exp);
  return true;
}

export function verifyFederationAssertion(input: {
  headerValue: string | null | undefined;
  peerCredential: string;
  /** Audience this instance answers to (operator-configured). */
  expectedAudience?: string;
  /** Scopes granted to the peer credential; assertion cannot widen them. */
  credentialScopes?: string[];
  nowMs?: number;
  /** Test hook / multi-process deployments may supply their own store. */
  replayCheck?: (nonce: string, exp: number, nowSec: number) => boolean;
}): FederationAssertionVerdict {
  const raw = (input.headerValue || '').trim();
  if (!raw) return { ok: false, reason: 'missing assertion' };
  if (raw.length > MAX_ASSERTION_BYTES) return { ok: false, reason: 'assertion too large' };
  const credential = (input.peerCredential || '').trim();
  if (!credential) return { ok: false, reason: 'no peer credential to verify against' };

  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== FEDERATION_ASSERTION_VERSION) {
    return { ok: false, reason: 'malformed assertion' };
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  let presentedSig: Buffer;
  try {
    presentedSig = Buffer.from(parts[2], 'base64url');
  } catch {
    return { ok: false, reason: 'malformed signature' };
  }
  const expectedSig = sign(credential, signingInput);
  if (
    presentedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(presentedSig, expectedSig)
  ) {
    return { ok: false, reason: 'bad signature' };
  }

  let payload: FederationAssertionPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed payload' };
  }
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (
    !payload ||
    typeof payload.iss !== 'string' ||
    !SAFE_ID.test(payload.iss) ||
    typeof payload.sub !== 'string' ||
    !SAFE_ID.test(payload.sub) ||
    payload.sub === 'default' ||
    typeof payload.aud !== 'string' ||
    !SAFE_ID.test(payload.aud) ||
    !Array.isArray(payload.scopes) ||
    payload.scopes.some((s) => typeof s !== 'string' || !SAFE_SCOPE.test(s)) ||
    typeof payload.nonce !== 'string' ||
    payload.nonce.length < 8 ||
    payload.nonce.length > 128 ||
    !Number.isFinite(payload.iat) ||
    !Number.isFinite(payload.exp) ||
    !Number.isFinite(payload.hops)
  ) {
    return { ok: false, reason: 'invalid payload fields' };
  }
  const expectedAud = (input.expectedAudience || DEFAULT_FEDERATION_AUDIENCE).trim();
  if (payload.aud !== expectedAud) {
    return { ok: false, reason: `audience mismatch (assertion for "${payload.aud}")` };
  }
  if (payload.exp - payload.iat > MAX_ASSERTION_TTL_SECONDS) {
    return { ok: false, reason: 'assertion ttl too long' };
  }
  if (payload.iat > nowSec + CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'assertion not yet valid' };
  }
  if (payload.exp < nowSec - CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'assertion expired' };
  }
  const credentialScopes = input.credentialScopes;
  if (credentialScopes && !credentialScopes.includes('*')) {
    const granted = new Set(credentialScopes);
    const widened = payload.scopes.filter((s) => !granted.has(s));
    if (widened.length > 0) {
      return { ok: false, reason: `assertion scopes exceed peer key: ${widened.join(',')}` };
    }
  }
  const replayOk = input.replayCheck
    ? input.replayCheck(payload.nonce, payload.exp, nowSec)
    : rememberNonce(payload.nonce, payload.exp, nowSec);
  if (!replayOk) return { ok: false, reason: 'assertion replayed' };

  return {
    ok: true,
    payload,
    // Namespaced so a federated "alice" can never collide with a
    // local user id or another peer's "alice".
    federatedUserId: `fed:${payload.iss}:${payload.sub}`,
  };
}

/** Operator gate: ELUVIX_FEDERATION_REQUIRE_ASSERTIONS=1 rejects
 *  peer traffic (hops>0 / peer-chain present) with no valid assertion
 *  instead of collapsing it to the peer key's identity. */
export function federationAssertionsRequired(
  env: Record<string, string | undefined> = process.env
): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (env.ELUVIX_FEDERATION_REQUIRE_ASSERTIONS || '').trim().toLowerCase()
  );
}

export function federationAudienceFromEnv(
  env: Record<string, string | undefined> = process.env
): string {
  const aud = (env.ELUVIX_FEDERATION_AUDIENCE || '').trim();
  return aud && SAFE_ID.test(aud) ? aud : DEFAULT_FEDERATION_AUDIENCE;
}

/** Mint + attach to an outbound peer header bag; no-op when the
 *  caller is anonymous/default or assertions are disabled for the peer. */
export function attachFederationAssertion(
  headers: Record<string, string>,
  input: {
    peerCredential?: string;
    issuerInstanceId: string;
    audience?: string;
    userId?: string;
    scopes?: string[];
    hops?: number;
    enabled?: boolean;
  }
): boolean {
  if (input.enabled === false || !input.peerCredential) return false;
  const assertion = mintFederationAssertion({
    peerCredential: input.peerCredential,
    issuerInstanceId: input.issuerInstanceId,
    audience: input.audience,
    userId: input.userId || '',
    scopes: input.scopes,
    hops: input.hops,
  });
  if (!assertion) return false;
  headers[FEDERATION_ASSERTION_HEADER] = assertion;
  return true;
}
