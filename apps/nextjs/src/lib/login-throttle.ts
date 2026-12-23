/**
 * Per-IP login throttling for the credentials authorize path (audit L-3).
 *
 * The login form was previously unthrottled: an attacker who could reach
 * the page could guess the admin password at full speed. Failures are now
 * counted per client IP; past a small free allowance, each failure locks
 * the IP out for an escalating window (30s, doubling, capped at 15min).
 * A successful login clears the counter. State is in-memory — a process
 * restart resets it, which is acceptable for a single-admin local app
 * and keeps no attacker-influenceable state on disk.
 */

interface FailureRecord {
  failures: number;
  lockedUntil: number;
  lastFailureAt: number;
}

const records = new Map<string, FailureRecord>();

const FREE_FAILURES = 4;
const BASE_LOCKOUT_MS = 30_000;
const MAX_LOCKOUT_MS = 15 * 60_000;

function lockoutForFailure(failures: number): number {
  if (failures <= FREE_FAILURES) return 0;
  const exponent = failures - FREE_FAILURES - 1;
  return Math.min(BASE_LOCKOUT_MS * 2 ** exponent, MAX_LOCKOUT_MS);
}

/** Milliseconds the key remains locked out (0 = attempts allowed). */
export function loginLockoutRemainingMs(key: string, now: number = Date.now()): number {
  const record = records.get(key);
  if (!record) return 0;
  // Forget stale records whose lockout and memory have both expired.
  if (record.lockedUntil <= now && now - record.lastFailureAt > MAX_LOCKOUT_MS) {
    records.delete(key);
    return 0;
  }
  return Math.max(0, record.lockedUntil - now);
}

export function recordLoginFailure(
  key: string,
  now: number = Date.now()
): { failures: number; lockoutMs: number } {
  const record = records.get(key) || { failures: 0, lockedUntil: 0, lastFailureAt: 0 };
  record.failures += 1;
  record.lastFailureAt = now;
  const lockoutMs = lockoutForFailure(record.failures);
  record.lockedUntil = lockoutMs > 0 ? now + lockoutMs : record.lockedUntil;
  records.set(key, record);
  if (records.size > 10_000) {
    for (const [k, v] of records) {
      if (v.lockedUntil <= now && now - v.lastFailureAt > MAX_LOCKOUT_MS) {
        records.delete(k);
      }
    }
  }
  return { failures: record.failures, lockoutMs };
}

export function recordLoginSuccess(key: string): void {
  records.delete(key);
}

export function __resetLoginThrottleForTests(): void {
  records.clear();
}

/**
 * M-5: throttle key is the peer (socket) address, not a client-controlled
 * header. The old code used the first X-Forwarded-For entry as the key,
 * so an attacker could present a fresh IP per attempt and never hit a
 * lockout. Forwarded headers are honored ONLY when the operator
 * explicitly configures a trusted proxy (ELUVIX_TRUST_PROXY=1, for a
 * deployment behind a reverse proxy that strips/forges them correctly);
 * by default server.mjs sits directly behind clients and forwarded
 * headers are ignored entirely. When no peer address is available
 * (NextAuth's authorize request exposes headers only in some runtimes),
 * all such attempts share the 'unknown' bucket, which still throttles.
 */
export function getLoginThrottleKey(
  req: { headers?: any; socket?: any; ip?: string; connection?: any } | undefined | null
): string {
  const peer =
    (req as any)?.socket?.remoteAddress ||
    (req as any)?.ip ||
    (req as any)?.connection?.remoteAddress ||
    null;
  if (typeof peer === 'string' && peer.trim()) return peer.trim();
  // Trusted-proxy deployments only: the proxy is expected to set a
  // single, verified client IP. Never trust this by default.
  if (process.env.ELUVIX_TRUST_PROXY === '1' || process.env.TRUST_PROXY === '1') {
    const headers = req?.headers;
    if (headers) {
      const read = (name: string): string | null => {
        try {
          if (typeof headers.get === 'function') return headers.get(name);
          const value = headers[name] ?? headers[name.toLowerCase()];
          return Array.isArray(value) ? value[0] : (value ?? null);
        } catch {
          return null;
        }
      };
      const forwarded = read('x-forwarded-for');
      if (forwarded) {
        const first = forwarded.split(',')[0]?.trim();
        if (first) return first;
      }
      const realIp = read('x-real-ip');
      if (realIp) return realIp.trim();
    }
  }
  return 'unknown';
}
