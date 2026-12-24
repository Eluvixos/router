import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getAppPaths } from './paths.js';
import { getRollingSpendUsd } from './db.js';
import { recordAuditEvent } from './audit.js';
import type { PaperclipKeyPolicy } from './paperclip-context.js';
import {
  authenticateLdapUser,
  resolveLdapConfig,
  type EluvixRole,
  type LdapAuthResult,
} from './ldap.js';

export type { EluvixRole, LdapAuthConfig, LdapUserRecord, LdapAuthResult } from './ldap.js';
export { authenticateLdapUser, resolveLdapConfig, getLdapStatus } from './ldap.js';

export type ApiKeyScope =
  | 'chat'
  | 'embeddings'
  | 'audio'
  | 'images'
  | 'mcp'
  | 'evals:live'
  | 'export'
  | 'admin:config'
  | 'batches'
  | 'rerank'
  | 'prompts'
  | 'webhooks'
  | 'paperclip'
  | 'report'
  | 'delegate'
  | 'calendar'
  | 'reminders'
  | 'mockup'
  | 'domain-write'
  // Voice-session credential (WatchTalk): approval decisions from a
  // key carrying this scope derive channel 'voice' server-side.
  | 'voice'
  // Persona/domain scopes (personas Phase 1): `persona:<id>` restricts a
  // key to the listed personas; `domain:<name>` grants read access to a
  // memory/report domain (health/finance/farm/grants/...). Keys without
  // any persona: entry keep legacy behaviour (any persona).
  | `persona:${string}`
  | `domain:${string}`
  | '*';

export const LITERAL_API_KEY_SCOPES: ReadonlyArray<ApiKeyScope> = [
  '*',
  'chat',
  'embeddings',
  'audio',
  'images',
  'mcp',
  'evals:live',
  'export',
  'admin:config',
  'batches',
  'rerank',
  'prompts',
  'webhooks',
  'paperclip',
  'report',
  'delegate',
  'calendar',
  'reminders',
  'mockup',
  'domain-write',
  'voice',
];

const LITERAL_API_KEY_SCOPE_SET = new Set<string>(LITERAL_API_KEY_SCOPES);
const PERSONA_SCOPE_PATTERN = /^persona:[a-z0-9][a-z0-9._-]{0,63}$/;
const DOMAIN_SCOPE_PATTERN = /^domain:(\*|[a-z0-9][a-z0-9._-]{0,63})$/;

/**
 * Validates whether a raw scope string is a valid ApiKeyScope, including
 * dynamic `persona:<id>` and `domain:<name>` (or `domain:*`) scopes.
 */
export function isValidApiKeyScope(raw: unknown): raw is ApiKeyScope {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return false;
  if (LITERAL_API_KEY_SCOPE_SET.has(normalized)) return true;
  if (PERSONA_SCOPE_PATTERN.test(normalized)) return true;
  if (DOMAIN_SCOPE_PATTERN.test(normalized)) return true;
  return false;
}

export interface AuthConfig {
  adminPassword?: string;
  /**
   * M-4: scrypt hash of the admin password, format
   * `scrypt:<saltHex>:<hashHex>` (N=16384, r=8, p=1, 64-byte key).
   * auth.json must never store the plaintext password; see
   * hashAdminPassword / verifyAdminPassword. `adminPassword` above is
   * a legacy plaintext field, migrated to this hash on load.
   */
  adminPasswordHash?: string;
  nextAuthSecret?: string;
  createdAt?: string;
}

export interface AuthConfigResult {
  /**
   * The plaintext admin password ONLY when it was freshly generated on
   * this run (isNew) or supplied via ADMIN_PASSWORD env. Otherwise ''
   * (empty): the password is stored only as a scrypt hash on disk and
   * must be verified with verifyAdminPassword(), never read back.
   * Callers must not persist or log this value.
   */
  adminPassword: string;
  adminPasswordHash?: string;
  nextAuthSecret: string;
  authFile: string;
  configDir: string;
  isNew: boolean;
}

/** scrypt parameters for the admin password hash (M-4). */
const ADMIN_PASSWORD_SCRYPT_N = 16384;
const ADMIN_PASSWORD_SCRYPT_R = 8;
const ADMIN_PASSWORD_SCRYPT_P = 1;
const ADMIN_PASSWORD_SCRYPT_KEYLEN = 64;

export function hashAdminPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, ADMIN_PASSWORD_SCRYPT_KEYLEN, {
    N: ADMIN_PASSWORD_SCRYPT_N,
    r: ADMIN_PASSWORD_SCRYPT_R,
    p: ADMIN_PASSWORD_SCRYPT_P,
  });
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifyAdminPassword(candidate: string, stored: string | undefined): boolean {
  if (!candidate || !stored) return false;
  if (stored.startsWith('scrypt:')) {
    const parts = stored.split(':');
    if (parts.length !== 3) return false;
    try {
      const salt = Buffer.from(parts[1], 'hex');
      const expected = Buffer.from(parts[2], 'hex');
      if (salt.length !== 16 || expected.length !== ADMIN_PASSWORD_SCRYPT_KEYLEN) return false;
      const derived = crypto.scryptSync(candidate, salt, ADMIN_PASSWORD_SCRYPT_KEYLEN, {
        N: ADMIN_PASSWORD_SCRYPT_N,
        r: ADMIN_PASSWORD_SCRYPT_R,
        p: ADMIN_PASSWORD_SCRYPT_P,
      });
      return crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }
  // Legacy plaintext comparison (migrated files / env-supplied values):
  // compare SHA-256 digests so the comparison is constant-time and
  // independent of the candidate's length.
  const presentedDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const candidateDigest = crypto.createHash('sha256').update(stored, 'utf8').digest();
  return crypto.timingSafeEqual(presentedDigest, candidateDigest);
}

/**
 * Generates a cryptographically secure random alphabetical string of specified length (default 24 letters)
 * without modulo bias.
 */
export function generateRandomLetters(length = 24): string {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += letters[crypto.randomInt(0, letters.length)];
  }
  return result;
}

/**
 * Ensures the XDG config and data directories exist. If an auth config does not exist,
 * generates a random 24-letter password and nextauth secret, writing it to auth.json.
 */
export function getOrCreateAuthConfig(appName = 'eluvix'): AuthConfigResult {
  const { configDir, dataDir } = getAppPaths(appName);

  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const authFile = path.join(configDir, 'auth.json');
  let authConfig: AuthConfig = {};
  let isNew = false;

  if (fs.existsSync(authFile)) {
    // Fail closed on a corrupt auth.json: the old code silently replaced
    // it with fresh credentials, locking the operator out (and re-displaying
    // a "first run" password) on a single bad byte. The corrupt file is
    // left untouched so nothing is lost; the operator repairs or deletes
    // it to regenerate.
    const raw = fs.readFileSync(authFile, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(
        `[Eluvix Auth] auth.json at ${authFile} is corrupt (invalid JSON) — refusing to overwrite it. Repair or delete the file to regenerate credentials.`
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        `[Eluvix Auth] auth.json at ${authFile} is corrupt (not a JSON object) — refusing to overwrite it. Repair or delete the file to regenerate credentials.`
      );
    }
    authConfig = parsed as AuthConfig;
  }

  // M-4: the admin password is stored only as a scrypt hash on disk.
  // - Fresh install: generate the plaintext, hash it, store the hash,
  //   and return the plaintext ONLY in this call's result (one-time
  //   first-run display, as named API keys do). It is never written
  //   to auth.json.
  // - Legacy plaintext auth.json: hash the stored password, rewrite
  //   the file with the hash only, and keep the plaintext in memory
  //   for this call only so the current process keeps working.
  // - Hashed auth.json: no plaintext exists anywhere; callers must
  //   verify a presented password with verifyAdminPassword().
  let oneTimePlaintextPassword: string | undefined;
  if (!authConfig.adminPasswordHash && !authConfig.adminPassword) {
    oneTimePlaintextPassword = generateRandomLetters(24);
    authConfig.adminPasswordHash = hashAdminPassword(oneTimePlaintextPassword);
    isNew = true;
  } else if (authConfig.adminPassword && !authConfig.adminPasswordHash) {
    oneTimePlaintextPassword = authConfig.adminPassword;
    authConfig.adminPasswordHash = hashAdminPassword(authConfig.adminPassword);
    // Migrate in place: drop the plaintext field from disk on this load.
    isNew = isNew || false;
    try {
      const migrated: AuthConfig = {
        ...authConfig,
        adminPasswordHash: authConfig.adminPasswordHash,
      };
      delete (migrated as any).adminPassword;
      migrated.createdAt = authConfig.createdAt || new Date().toISOString();
      fs.writeFileSync(authFile, JSON.stringify(migrated, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      authConfig = migrated;
    } catch {
      // Best effort: verification below still works against the
      // in-memory hash even if the rewrite failed; the plaintext
      // remains on disk until a later successful load, which is no
      // worse than before this change.
    }
  } else if (authConfig.adminPassword) {
    // Both fields present (e.g. a hand-edited file): the hash wins,
    // and the plaintext is dropped from disk on the next write below.
    oneTimePlaintextPassword = undefined;
    delete (authConfig as any).adminPassword;
    try {
      fs.writeFileSync(authFile, JSON.stringify(authConfig, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {}
  }

  if (!authConfig.nextAuthSecret) {
    authConfig.nextAuthSecret = crypto.randomBytes(32).toString('hex');
    isNew = true;
  }

  if (isNew) {
    authConfig.createdAt = new Date().toISOString();
    // Never write a plaintext adminPassword to disk.
    const toWrite: AuthConfig = { ...authConfig };
    delete (toWrite as any).adminPassword;
    fs.writeFileSync(authFile, JSON.stringify(toWrite, null, 2), {
      encoding: 'utf8',
      mode: 0o600
    });
  }

  // Re-assert the restrictive mode on every load (audit S-4, Tier 4):
  // writeFileSync's `mode` only applies at creation, so a pre-existing
  // auth.json with loose permissions (copied in, restored from backup,
  // created by another tool) would otherwise stay world-readable forever.
  try {
    fs.chmodSync(authFile, 0o600);
  } catch {
    // Best effort — e.g. filesystems without POSIX modes.
  }

  // M-4: the effective plaintext password is known only when the
  // operator supplied it via env, or when it was generated / migrated
  // in memory on this call. A hashed file alone yields '' — verification
  // goes through verifyAdminPassword() against adminPasswordHash.
  // Do NOT set process.env.ADMIN_PASSWORD from disk: there is no
  // plaintext on disk to set it from, and doing so would re-expose it
  // to every child process / the Edge middleware's env.
  const effectiveAdminPassword =
    process.env.ADMIN_PASSWORD || oneTimePlaintextPassword || '';
  const effectiveNextAuthSecret = process.env.NEXTAUTH_SECRET || authConfig.nextAuthSecret;

  // Do not mutate process.env.ADMIN_PASSWORD so disk rotations take effect
  if (!process.env.NEXTAUTH_SECRET && effectiveNextAuthSecret) {
    process.env.NEXTAUTH_SECRET = effectiveNextAuthSecret;
  }

  return {
    adminPassword: effectiveAdminPassword,
    adminPasswordHash: authConfig.adminPasswordHash,
    nextAuthSecret: effectiveNextAuthSecret,
    authFile,
    configDir,
    isNew
  };
}

/**
 * Verifies a presented admin password against every configured source,
 * in order: the ADMIN_PASSWORD env override (plaintext), then the
 * scrypt hash in auth.json. Returns false when no source is configured.
 * Use this instead of comparing against getOrCreateAuthConfig().adminPassword,
 * which is '' for a hashed file-based password.
 */
export function verifyAdminPasswordAgainstConfig(
  candidate: string,
  appName = 'eluvix'
): boolean {
  if (!candidate) return false;
  if (process.env.ADMIN_PASSWORD) {
    if (verifyAdminPassword(candidate, process.env.ADMIN_PASSWORD)) return true;
  }
  try {
    const { adminPasswordHash } = getOrCreateAuthConfig(appName);
    if (adminPasswordHash && verifyAdminPassword(candidate, adminPasswordHash)) return true;
  } catch {
    return false;
  }
  return false;
}

export interface NamedApiKey {
  id: string;
  /**
   * Returned in full (`elx_<32-letters>`) ONLY at creation time from `createNamedApiKey()`.
   * On disk in `keys.json` and when listed via `listNamedApiKeys()`, `key` is masked to `${keyPrefix}...`
   * while `keyHash` stores the SHA-256 hex digest of the raw key.
   */
  key: string;
  keyHash?: string;
  keyPrefix?: string;
  label: string;
  origin: 'client' | 'harness' | 'playground';
  userId: string;
  role?: EluvixRole;
  memoryProfile?: string;
  scopes?: ApiKeyScope[];
  expiresAt?: string;
  /** H10: containment suspension expiry; resolveBearerToken refuses while future. */
  suspendedUntil?: string;
  maxDailySpendUsd?: number;
  rpm?: number;
  paperclip?: PaperclipKeyPolicy;
  /** Persona this key defaults to when a request names none. */
  persona?: string;
  createdAt: string;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

interface KeysFileCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  keys: NamedApiKey[];
}

const keysFileCache = new Map<string, KeysFileCacheEntry>();
const keyRpmWindows = new Map<string, number[]>();

export function clearApiKeysCache(): void {
  keysFileCache.clear();
  keyRpmWindows.clear();
  spendReservations.clear();
}

function getKeysFilePath(appName = 'eluvix'): string {
  const { configDir } = getAppPaths(appName);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  return path.join(configDir, 'keys.json');
}

function writeKeysFileAtomic(keysFile: string, keys: NamedApiKey[]): void {
  const tmpFile = `${keysFile}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(keys, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpFile, keysFile);
  try {
    const stat = fs.statSync(keysFile);
    keysFileCache.set(keysFile, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, keys: keys.map((k) => ({ ...k })) });
  } catch {
    keysFileCache.delete(keysFile);
  }
}

/**
 * Loads `keys.json` with an `mtimeMs`-invalidated in-memory cache and automatically
 * migrates any legacy plaintext `elx_...` keys in place to `keyHash = sha256(key)` +
 * `keyPrefix` + masked `key = "${keyPrefix}..."`.
 */
export function listNamedApiKeys(appName = 'eluvix'): NamedApiKey[] {
  const keysFile = getKeysFilePath(appName);
  if (!fs.existsSync(keysFile)) {
    keysFileCache.delete(keysFile);
    return [];
  }
  // L5: re-assert the restrictive mode on every load (audit S-4, Tier 4
  // pattern from `auth.json` above): a pre-existing `keys.json` with
  // loose permissions (copied in, restored from backup, created by
  // another tool) would otherwise stay world-readable forever.
  try {
    fs.chmodSync(keysFile, 0o600);
  } catch {
    // Best effort — e.g. filesystems without POSIX modes.
  }
  try {
    const stat = fs.statSync(keysFile);
    const cached = keysFileCache.get(keysFile);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
      return cached.keys.map((k) => ({ ...k }));
    }

    const parsed = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    if (!Array.isArray(parsed)) {
      throw new Error(`[Eluvix Auth] keys.json at ${keysFile} is corrupt (not an array) — refusing to treat it as empty.`);
    }

    let migratedCount = 0;
    const normalized: NamedApiKey[] = parsed.map((entry: any) => {
      const rawKey = typeof entry?.key === 'string' ? entry.key : '';
      const isPlaintextElx =
        rawKey.startsWith('elx_') &&
        !rawKey.endsWith('...') &&
        rawKey.length >= 12 &&
        !entry.keyHash;
      if (isPlaintextElx) {
        migratedCount += 1;
        const prefix = rawKey.slice(0, 8);
        return {
          ...entry,
          keyHash: hashApiKey(rawKey),
          keyPrefix: prefix,
          key: `${prefix}...`,
        };
      }
      const normalizedEntry = { ...(entry as NamedApiKey) };
      // M12: non-finite / non-positive caps are dropped only when absent;
      // a present-but-invalid cap fails closed in resolveBearerToken.
      if (normalizedEntry.maxDailySpendUsd != null &&
          !(typeof normalizedEntry.maxDailySpendUsd === 'number' && Number.isFinite(normalizedEntry.maxDailySpendUsd) && normalizedEntry.maxDailySpendUsd > 0)) {
        normalizedEntry.maxDailySpendUsd = Number.NaN;
      }
      if (normalizedEntry.rpm != null &&
          !(typeof normalizedEntry.rpm === 'number' && Number.isFinite(normalizedEntry.rpm) && normalizedEntry.rpm > 0)) {
        normalizedEntry.rpm = Number.NaN;
      }
      return normalizedEntry;
    });

    if (migratedCount > 0) {
      writeKeysFileAtomic(keysFile, normalized);
    } else {
      keysFileCache.set(keysFile, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, keys: normalized });
    }

    return normalized.map((k) => ({ ...k }));
  } catch (err) {
    // M12: a corrupt keys.json must never read as "no keys" — a later
    // create would overwrite every existing key. Fail closed and leave
    // the file untouched for operator repair.
    if (err instanceof SyntaxError || (err instanceof Error && err.message.includes('keys.json'))) {
      throw new Error(
        `[Eluvix Auth] keys.json at ${keysFile} is corrupt — refusing to load or overwrite it. Repair or delete the file.`
      );
    }
    throw err;
  }
}

export function createNamedApiKey(
  input: {
    label?: string;
    name?: string;
    origin?: 'client' | 'harness' | 'playground';
    userId?: string;
    role?: EluvixRole;
    memoryProfile?: string;
    scopes?: ApiKeyScope[];
    expiresAt?: string;
    maxDailySpendUsd?: number;
    rpm?: number;
    paperclip?: PaperclipKeyPolicy;
    persona?: string;
    actorId?: string;
  },
  appName = 'eluvix'
): NamedApiKey {
  const keysFile = getKeysFilePath(appName);
  const keys = listNamedApiKeys(appName);
  const rawLabel = (input.label || input.name || 'API Key').trim() || 'API Key';
  const rawPlaintextKey = `elx_${generateRandomLetters(32)}`;
  const keyPrefix = rawPlaintextKey.slice(0, 8);
  const keyHash = hashApiKey(rawPlaintextKey);
  const createdAt = new Date().toISOString();

  // L5: reject an unparseable expiry at creation. The old code stored
  // whatever string was passed and `resolveBearerToken` skipped
  // unparseable values, so a key with a bad `expiresAt` never expired.
  if (input.maxDailySpendUsd != null && !(Number.isFinite(input.maxDailySpendUsd) && input.maxDailySpendUsd > 0)) {
    throw new Error('Cannot create API key: maxDailySpendUsd must be a finite positive number');
  }
  if (input.rpm != null && !(Number.isFinite(input.rpm) && input.rpm > 0)) {
    throw new Error('Cannot create API key: rpm must be a finite positive number');
  }
  if (input.expiresAt && !Number.isFinite(Date.parse(input.expiresAt))) {
    throw new Error(
      `Cannot create API key: expiresAt "${input.expiresAt}" is not a parseable date`
    );
  }

  const persistedRecord: NamedApiKey = {
    id: `key_${crypto.randomBytes(6).toString('hex')}`,
    key: `${keyPrefix}...`,
    keyHash,
    keyPrefix,
    label: rawLabel,
    origin: input.origin || 'client',
    userId: input.userId?.trim() || 'default',
    role: input.role || 'operator',
    memoryProfile: input.memoryProfile,
    // L5: always store scopes explicitly. The old code stored no `scopes`
    // field when none were given, and the scope check only runs when
    // `entry.scopes` is non-empty — so a key created with no scopes was
    // silently a wildcard. `['*']` is the same effective access, now
    // explicit and visible instead of implicit.
    scopes:
      Array.isArray(input.scopes) && input.scopes.length > 0 ? input.scopes : ['*'],
    // M-7: new keys default to finite limits instead of unlimited.
    // An admin can still pass explicit rpm / expiresAt / maxDailySpendUsd
    // to override; a key created with no limits now expires in 90 days
    // and is capped at 300 requests/minute, so a leaked/shared key cannot
    // drive unlimited inference spend until someone manually revokes it.
    ...(input.expiresAt
      ? { expiresAt: input.expiresAt }
      : { expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString() }),
    ...(typeof input.maxDailySpendUsd === 'number' && input.maxDailySpendUsd > 0
      ? { maxDailySpendUsd: input.maxDailySpendUsd }
      : {}),
    ...(typeof input.rpm === 'number' && input.rpm > 0 ? { rpm: input.rpm } : { rpm: 300 }),
    ...(input.paperclip ? { paperclip: input.paperclip } : {}),
    ...(input.persona?.trim() ? { persona: input.persona.trim().toLowerCase() } : {}),
    createdAt,
  };

  keys.push(persistedRecord);
  writeKeysFileAtomic(keysFile, keys);

  try {
    recordAuditEvent({
      actorId: input.actorId || input.userId || 'default',
      actorRole: input.role || 'admin',
      action: 'api_key.create',
      resourceType: 'api_key',
      resourceId: persistedRecord.id,
      details: {
        label: persistedRecord.label,
        keyPrefix,
        userId: persistedRecord.userId,
        role: persistedRecord.role,
        origin: persistedRecord.origin,
        scopes: persistedRecord.scopes || ['*'],
        expiresAt: persistedRecord.expiresAt || null,
      },
    });
  } catch {
    // Non-fatal if audit DB is unavailable
  }

  return {
    ...persistedRecord,
    key: rawPlaintextKey,
  };
}

export function revokeNamedApiKey(id: string, appName = 'eluvix', actorId = 'default'): boolean {
  const keysFile = getKeysFilePath(appName);
  const keys = listNamedApiKeys(appName);
  const target = keys.find((k) => k.id === id);
  const next = keys.filter((k) => k.id !== id);
  if (next.length === keys.length) return false;
  writeKeysFileAtomic(keysFile, next);
  keyRpmWindows.delete(id);

  try {
    recordAuditEvent({
      actorId,
      actorRole: 'admin',
      action: 'api_key.revoke',
      resourceType: 'api_key',
      resourceId: id,
      details: {
        label: target?.label || id,
        keyPrefix: target?.keyPrefix || null,
        userId: target?.userId || 'default',
      },
    });
  } catch {
    // Non-fatal
  }

  return true;
}

// H18: in-process spend reservations so concurrent requests cannot all
// pass a check-before-spend cap. Reservations expire after 10 minutes;
// actual spend lands in request_logs and then counts via rolling spend.
const spendReservations = new Map<string, Array<{ amountUsd: number; expiresAtMs: number }>>();
function reservedSpendUsd(keyId: string, nowMs: number): number {
  const list = (spendReservations.get(keyId) || []).filter((r) => r.expiresAtMs > nowMs);
  spendReservations.set(keyId, list);
  return list.reduce((sum, r) => sum + r.amountUsd, 0);
}
export function reservedApiKeySpendUsd(keyId: string, nowMs = Date.now()): number {
  return reservedSpendUsd(keyId, nowMs);
}

/**
 * H18 dispatch-time reservation: atomically (in-process) check
 * rolling spend + outstanding reservations + this amount against the
 * key cap and reserve. Returns a release fn, or null when the cap
 * would be exceeded (caller must refuse, 429). Release in a finally
 * after the request is logged, so actual spend then counts via
 * request_logs instead of the reservation.
 */
export function tryReserveApiKeySpend(
  keyId: string,
  amountUsd: number,
  capUsd: number,
  userId = 'default',
  nowMs = Date.now()
): (() => void) | null {
  if (!keyId || !(amountUsd > 0) || !Number.isFinite(amountUsd)) return () => {};
  if (!(typeof capUsd === 'number' && Number.isFinite(capUsd) && capUsd > 0)) return null;
  let rolling: number;
  try {
    rolling = getRollingSpendUsd(24, userId);
  } catch {
    return null; // fail closed: cannot prove headroom
  }
  if (rolling + reservedSpendUsd(keyId, nowMs) + amountUsd > capUsd) return null;
  return reserveApiKeySpend(keyId, amountUsd, nowMs);
}

/** H10: suspend a named key until `untilIso` (containment). Returns false if no such key. */
export function suspendNamedApiKey(id: string, untilIso: string, appName = 'eluvix'): boolean {
  const keys = listNamedApiKeys(appName);
  const target = keys.find((k) => k.id === id);
  if (!target) return false;
  target.suspendedUntil = untilIso;
  writeKeysFileAtomic(getKeysFilePath(appName), keys);
  return true;
}

/** H10: clear a key suspension (uncontain). Returns false if no such key. */
export function clearNamedApiKeySuspension(id: string, appName = 'eluvix'): boolean {
  const keys = listNamedApiKeys(appName);
  const target = keys.find((k) => k.id === id);
  if (!target) return false;
  if (target.suspendedUntil) {
    delete target.suspendedUntil;
    writeKeysFileAtomic(getKeysFilePath(appName), keys);
  }
  return true;
}

export function reserveApiKeySpend(keyId: string, amountUsd: number, nowMs = Date.now()): () => void {
  if (!keyId || !(amountUsd > 0) || !Number.isFinite(amountUsd)) return () => {};
  const entry = { amountUsd, expiresAtMs: nowMs + 10 * 60_000 };
  const list = spendReservations.get(keyId) || [];
  list.push(entry);
  spendReservations.set(keyId, list);
  return () => {
    const cur = spendReservations.get(keyId) || [];
    spendReservations.set(keyId, cur.filter((r) => r !== entry));
  };
}

function checkKeySlidingWindowRpm(keyId: string, rpmLimit: number, nowMs: number): boolean {
  const windowStart = nowMs - 60_000;
  const existing = keyRpmWindows.get(keyId) || [];
  const active = existing.filter((ts) => ts > windowStart);
  if (active.length >= rpmLimit) {
    keyRpmWindows.set(keyId, active);
    return false;
  }
  active.push(nowMs);
  keyRpmWindows.set(keyId, active);
  return true;
}

export interface ResolveBearerTokenOptions {
  requiredScope?: ApiKeyScope;
  nowMs?: number;
  currentDailySpendUsd?: number;
  enforceRateLimit?: boolean;
}

export function resolveBearerToken(
  token: string,
  adminPasswordOrAppName?: string,
  appName = 'eluvix',
  options?: ResolveBearerTokenOptions
): {
  valid: boolean;
  reason?: 'invalid-key' | 'expired' | 'suspended' | 'insufficient-scope' | 'rate-limited' | 'budget-exceeded';
  isAdmin?: boolean;
  userId: string;
  role?: EluvixRole;
  origin: 'client' | 'harness' | 'playground';
  keyId?: string;
  keyLabel?: string;
  scopes?: ApiKeyScope[];
  expiresAt?: string;
  /** H10: containment suspension expiry; resolveBearerToken refuses while future. */
  suspendedUntil?: string;
  maxDailySpendUsd?: number;
  rpm?: number;
  paperclip?: PaperclipKeyPolicy;
  persona?: string;
} {
  if (!token) {
    return { valid: false, reason: 'invalid-key', userId: 'default', origin: 'client' };
  }
  // M-4: verify the admin password against the scrypt hash in auth.json
  // (or the ADMIN_PASSWORD env override). verifyAdminPassword is
  // constant-time for both the scrypt and legacy-plaintext cases.
  // adminPasswordOrAppName, when it is not an app name, is treated as
  // an explicit plaintext admin password to check as well (test callers).
  const isAdminToken =
    verifyAdminPasswordAgainstConfig(token, appName) ||
    (adminPasswordOrAppName && adminPasswordOrAppName !== appName
      ? verifyAdminPassword(token, adminPasswordOrAppName)
      : false);
  if (isAdminToken) {
    return {
      valid: true,
      isAdmin: true,
      userId: 'default',
      role: 'admin',
      origin: 'client',
      keyLabel: 'admin',
      scopes: ['*'],
    };
  }
  const a = Buffer.from(token);

  const candidateHash = hashApiKey(token);
  const candidateHashBuf = Buffer.from(candidateHash, 'utf8');
  const keys = listNamedApiKeys(appName);
  const nowMs = options?.nowMs ?? Date.now();

  for (const entry of keys) {
    let matched = false;
    if (entry.keyHash) {
      const storedHashBuf = Buffer.from(entry.keyHash, 'utf8');
      if (
        candidateHashBuf.length === storedHashBuf.length &&
        crypto.timingSafeEqual(candidateHashBuf, storedHashBuf)
      ) {
        matched = true;
      }
    } else if (entry.key && !entry.key.endsWith('...')) {
      const kb = Buffer.from(entry.key);
      if (a.length === kb.length && crypto.timingSafeEqual(a, kb)) {
        matched = true;
      }
    }

    if (matched) {
      // 1. Check expiration
      if (entry.expiresAt) {
        const expMs = Date.parse(entry.expiresAt);
        if (!Number.isFinite(expMs) || nowMs >= expMs) {
          return {
            valid: false,
            reason: 'expired',
            userId: entry.userId || 'default',
            role: entry.role || 'operator',
            origin: entry.origin || 'client',
            keyId: entry.id,
            keyLabel: entry.label,
            expiresAt: entry.expiresAt,
          };
        }
      }

      // 1b. H10 containment suspension (unparseable = fail closed).
      if (entry.suspendedUntil) {
        const suspMs = Date.parse(entry.suspendedUntil);
        if (!Number.isFinite(suspMs) || nowMs < suspMs) {
          return {
            valid: false,
            reason: 'suspended',
            userId: entry.userId || 'default',
            role: entry.role || 'operator',
            origin: entry.origin || 'client',
            keyId: entry.id,
            keyLabel: entry.label,
            expiresAt: entry.suspendedUntil,
          };
        }
      }

      // 2. Check required scope
      if (
        options?.requiredScope &&
        !(Array.isArray(entry.scopes) &&
          (entry.scopes.includes('*') || entry.scopes.includes(options.requiredScope)))
      ) {
        return {
          valid: false,
          reason: 'insufficient-scope',
          userId: entry.userId || 'default',
          role: entry.role || 'operator',
          origin: entry.origin || 'client',
          keyId: entry.id,
          keyLabel: entry.label,
          scopes: entry.scopes,
        };
      }

      // 3. Check per-key daily spend cap. Hunt-3 C-M2: the cap used to be
      // dead code in production — it only fired when the caller passed
      // currentDailySpendUsd, and no production caller did. The lookup now
      // happens here, inside resolveBearerToken: an explicit
      // currentDailySpendUsd still wins (tests / offline callers), otherwise
      // the key owner's rolling 24h spend is read from the request logs.
      // request_logs carry user_id, not key id, so the cap is enforced
      // against the key owner's spend — keys sharing a userId share the
      // budget, which fails closed rather than letting either key overspend.
      if (entry.maxDailySpendUsd != null) {
        let currentDailySpendUsd: number;
        if (!(typeof entry.maxDailySpendUsd === 'number' && Number.isFinite(entry.maxDailySpendUsd) && entry.maxDailySpendUsd > 0)) {
          currentDailySpendUsd = Number.POSITIVE_INFINITY;
        } else if (typeof options?.currentDailySpendUsd === 'number') {
          currentDailySpendUsd = options.currentDailySpendUsd;
        } else {
          try {
            currentDailySpendUsd = getRollingSpendUsd(24, entry.userId || 'default') + reservedSpendUsd(entry.id, nowMs);
          } catch {
            currentDailySpendUsd = Number.POSITIVE_INFINITY;
          }
        }
        if (currentDailySpendUsd >= entry.maxDailySpendUsd) {
          return {
            valid: false,
            reason: 'budget-exceeded',
            userId: entry.userId || 'default',
            role: entry.role || 'operator',
            origin: entry.origin || 'client',
            keyId: entry.id,
            keyLabel: entry.label,
            maxDailySpendUsd: entry.maxDailySpendUsd,
          };
        }
      }

      // 4. Check per-key sliding-window RPM rate limit
      if (options?.enforceRateLimit !== false && entry.rpm != null &&
          !(typeof entry.rpm === 'number' && Number.isFinite(entry.rpm) && entry.rpm > 0)) {
        return {
          valid: false, reason: 'rate-limited', userId: entry.userId || 'default',
          role: entry.role || 'operator', origin: entry.origin || 'client',
          keyId: entry.id, keyLabel: entry.label,
        };
      }
      if (
        options?.enforceRateLimit !== false &&
        typeof entry.rpm === 'number' &&
        entry.rpm > 0
      ) {
        const okRpm = checkKeySlidingWindowRpm(entry.id, entry.rpm, nowMs);
        if (!okRpm) {
          return {
            valid: false,
            reason: 'rate-limited',
            userId: entry.userId || 'default',
            role: entry.role || 'operator',
            origin: entry.origin || 'client',
            keyId: entry.id,
            keyLabel: entry.label,
            rpm: entry.rpm,
          };
        }
      }

      return {
        valid: true,
        isAdmin: entry.role === 'admin',
        userId: entry.userId || 'default',
        role: entry.role || 'operator',
        origin: entry.origin || 'client',
        keyId: entry.id,
        keyLabel: entry.label,
        scopes: entry.scopes,
        expiresAt: entry.expiresAt,
        maxDailySpendUsd: entry.maxDailySpendUsd,
        rpm: entry.rpm,
        ...(entry.paperclip ? { paperclip: entry.paperclip } : {}),
        ...(entry.persona ? { persona: entry.persona } : {}),
      };
    }
  }

  return { valid: false, reason: 'invalid-key', userId: 'default', origin: 'client' };
}

/**
 * Unified credential authenticator supporting both LDAP and local break-glass admin.
 */
export async function authenticateEluvixCredentials(
  username?: string,
  password?: string,
  appName = 'eluvix'
): Promise<LdapAuthResult> {
  const trimmedUser = (username || '').trim();
  const trimmedPass = password || '';

  if (!trimmedPass) {
    return { authenticated: false, error: 'Password is required' };
  }

  // M-4 + L-1: verify against the scrypt hash / ADMIN_PASSWORD env only.
  // The legacy Enclavix credential is removed (see server.mjs /
  // middleware.ts): LEGACY_ADMIN_PASSWORD is no longer honored anywhere.
  const isLocalAdminPass = verifyAdminPasswordAgainstConfig(trimmedPass, appName);

  const ldapConfig = resolveLdapConfig(undefined, appName);

  // 1. Local admin check if username is blank or explicitly admin/local
  if (!trimmedUser || trimmedUser.toLowerCase() === 'admin' || trimmedUser.toLowerCase() === 'local') {
    if (isLocalAdminPass) {
      if (ldapConfig.enabled && !ldapConfig.allowLocalBreakGlass) {
        return {
          authenticated: false,
          error: 'Local break-glass administrator login is disabled by policy',
        };
      }
      return {
        authenticated: true,
        userId: 'default',
        username: 'admin',
        displayName: 'Local Administrator',
        role: 'admin',
        groups: ['local-admin', 'break-glass'],
        authSource: 'local',
      };
    }
  }

  // 2. If LDAP is enabled and a username was provided, attempt LDAP authentication
  if (ldapConfig.enabled && trimmedUser) {
    const ldapRes = await authenticateLdapUser(trimmedUser, trimmedPass, ldapConfig, appName);
    if (ldapRes.authenticated) {
      return ldapRes;
    }
    // If LDAP failed, but caller used admin/local with local admin pass and break-glass is allowed
    if (
      isLocalAdminPass &&
      ldapConfig.allowLocalBreakGlass &&
      (trimmedUser.toLowerCase() === 'admin' || trimmedUser.toLowerCase() === 'local')
    ) {
      return {
        authenticated: true,
        userId: 'default',
        username: 'admin',
        displayName: 'Local Administrator (Break-Glass)',
        role: 'admin',
        groups: ['local-admin', 'break-glass'],
        authSource: 'local',
      };
    }
    return ldapRes;
  }

  // 3. Fallback when LDAP is disabled: verify local admin password
  if (isLocalAdminPass) {
    return {
      authenticated: true,
      userId: 'default',
      username: trimmedUser || 'admin',
      displayName: 'Local Administrator',
      role: 'admin',
      groups: ['local-admin'],
      authSource: 'local',
    };
  }

  return { authenticated: false, error: 'Invalid username or password' };
}


