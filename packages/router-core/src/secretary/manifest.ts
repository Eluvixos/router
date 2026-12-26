/**
 * Secretary scope manifests (Phase 1a) — the clearance object every
 * secretary conversation runs under.
 *
 * Server-only module: it imports `node:crypto` / `node:fs` (HMAC signing
 * with a server-held key, key file under the config dir) and the SQLite
 * store, so it must NEVER be imported by browser/client code. The
 * `/secretary` console and editor consume manifest JSON from the REST
 * API instead. The context assembler (`./assembler.ts`) is the pure,
 * browser-safe half.
 *
 * Rules enforced here:
 * - Manifests are minted server-side from (proved identity scopes ∩
 *   requested scope template). A client may request a scope; it can
 *   never supply grants. Requesting beyond grants drops the grant with
 *   an explicit notice — except private scopes (health/family), which
 *   fail closed with `scope_not_granted` (no silent downgrade).
 * - Expiry defaults to 12h, hard max 7d. Scope switch = close the old
 *   manifest (audit event) + mint a new one; no packet survives a
 *   switch unless the new manifest re-grants its source (assembler).
 * - Child (delegation) manifests are strict subsets of their parent:
 *   sources/tools/partitions can only narrow, locality can only
 *   tighten, budget/expiry can only shrink.
 * - Every manifest is HMAC-SHA256 signed over canonical JSON with a
 *   server key; tampering or a foreign key fails verification.
 * - Ownership is strict per-user (multi-user brains): every store read
 *   is scoped by ownerId, RLS-shaped so a future Supabase-or-further
 *   substrate can enforce the same predicate in the database. The
 *   builtin SQLite store is the Phase 1a implementation behind the
 *   `ManifestStore` interface.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJsonStringify, recordAuditEvent } from '../audit.js';
import { getDb, type SqliteDb } from '../db.js';
import { getAppPaths } from '../paths.js';
import { grantedDomainScopes } from '../personas.js';

export type ScopeId =
  | 'health'
  | 'projects'
  | 'family'
  | 'personal'
  | 'side-conversation'
  | 'briefing'
  | (string & {});

export type ModelCeiling = 'local-only' | 'lan' | 'cloud-allowed';

/** Locality rank: higher = more permissive. Narrowing lowers the rank. */
export const MODEL_CEILING_RANK: Record<ModelCeiling, number> = {
  'local-only': 0,
  lan: 1,
  'cloud-allowed': 2,
};

export type AutonomyMode = 'prepare-and-tap' | 'autonomous' | 'read-only';

export interface SourceGrant {
  source: string;
  access: 'read';
  /** Domain this source belongs to (connector domain), when applicable. */
  domain?: string;
  fields?: string[];
  since?: string;
  until?: string;
}

export interface ToolGrant {
  tool: string;
  maxCalls: number;
  /** Approval class required before execution: none / voice / tap. */
  approval: 'none' | 'voice' | 'tap';
}

export interface DestGrant {
  dest: string;
  urlRef?: string;
}

export interface ScopeManifest {
  id: string;
  /** Proved identity that owns this manifest (strict per-user brain). */
  ownerId: string;
  /** Same proved identity, kept under the plan §3.1 field name. */
  userId: string;
  scope: ScopeId;
  purpose: string;
  readableSources: SourceGrant[];
  callableTools: ToolGrant[];
  outputDestinations: DestGrant[];
  modelCeiling: ModelCeiling;
  memory: {
    readPartitions: string[];
    writePartition: string;
    semanticPromotion: 'tap' | 'never';
  };
  retention: { episodicDays: number; packetCacheMinutes: number };
  approvalPolicy: {
    externalSend: 'tap';
    stateChange: 'tap' | 'voice-allowed-kinds';
    spendUsdAbove: number;
  };
  /** Per-task autonomy; default 'prepare-and-tap' (GUI-configurable, P1c). */
  autonomyPerTask: Record<string, AutonomyMode>;
  budget: { maxDailySpendUsd?: number; maxToolCalls: number };
  createdAt: string;
  expiresAt: string;
  parentManifestId?: string;
  signature: string;
}

export class ManifestError extends Error {
  readonly code:
    | 'scope_not_granted'
    | 'unknown_scope'
    | 'subset_violation'
    | 'expired'
    | 'closed'
    | 'not_found'
    | 'forbidden'
    | 'bad_signature'
    | 'invalid_input';
  readonly notices: string[];
  constructor(code: ManifestError['code'], message: string, notices: string[] = []) {
    super(message);
    this.name = 'ManifestError';
    this.code = code;
    this.notices = notices;
  }
}

export interface ManifestIdentity {
  userId: string;
  scopes?: string[];
  role?: string;
  via?: string;
}

interface TemplateSource extends SourceGrant {
  /** `domain:<name>` grant required for this source to survive minting. */
  requiredDomain?: string;
  /** Feature scope (calendar/reminders/report/…) required to survive. */
  requiredScope?: string;
}
interface TemplateTool extends ToolGrant {
  requiredScope?: string;
}
interface TemplatePartition {
  partition: string;
  requiredDomain?: string;
}

export interface ScopeTemplate {
  scope: ScopeId;
  purpose: string;
  /** Private scopes fail closed at mint when this domain is ungranted. */
  requiredDomain?: string;
  sources: TemplateSource[];
  tools: TemplateTool[];
  destinations: DestGrant[];
  modelCeiling: ModelCeiling;
  readPartitions: TemplatePartition[];
  writePartition: string;
  semanticPromotion: 'tap' | 'never';
  retention: { episodicDays: number; packetCacheMinutes: number };
  approvalPolicy: ScopeManifest['approvalPolicy'];
  maxToolCalls: number;
}

const READ_TOOLS: TemplateTool[] = [
  { tool: 'calendar_list', maxCalls: 20, approval: 'none', requiredScope: 'calendar' },
  { tool: 'calendar_find_free_slots', maxCalls: 20, approval: 'none', requiredScope: 'calendar' },
  { tool: 'reminders_list', maxCalls: 20, approval: 'none', requiredScope: 'reminders' },
  { tool: 'approvals_list', maxCalls: 20, approval: 'none', requiredScope: 'domain-write' },
  { tool: 'secretary_remember_preference', maxCalls: 10, approval: 'none', requiredScope: 'memory' },
  { tool: 'secretary_memory_propose', maxCalls: 20, approval: 'none', requiredScope: 'memory' },
];
const REMINDER_WRITE_TOOLS: TemplateTool[] = [
  { tool: 'reminders_create', maxCalls: 10, approval: 'none', requiredScope: 'reminders' },
  { tool: 'reminders_complete', maxCalls: 10, approval: 'none', requiredScope: 'reminders' },
  { tool: 'reminders_snooze', maxCalls: 10, approval: 'none', requiredScope: 'reminders' },
];
const APPROVAL_TOOLS: TemplateTool[] = [
  { tool: 'approvals_create', maxCalls: 10, approval: 'none', requiredScope: 'domain-write' },
  { tool: 'approvals_decide_voice', maxCalls: 10, approval: 'voice', requiredScope: 'domain-write' },
];

export const SCOPE_TEMPLATES: Record<string, ScopeTemplate> = {
  health: {
    scope: 'health',
    purpose: 'Health: FitDjinn diet/exercise, weight, sleep, gym calendar blocks.',
    requiredDomain: 'health',
    sources: [
      { source: 'fitdjinn', access: 'read', domain: 'health', requiredDomain: 'health' },
      { source: 'calendar', access: 'read', requiredScope: 'calendar', fields: ['title', 'startsAt', 'endsAt'] },
      { source: 'memory', access: 'read' },
    ],
    tools: [...READ_TOOLS, ...REMINDER_WRITE_TOOLS, ...APPROVAL_TOOLS],
    destinations: [{ dest: 'chat' }],
    modelCeiling: 'local-only',
    readPartitions: [
      { partition: 'health' },
      { partition: 'domain:health', requiredDomain: 'health' },
    ],
    writePartition: 'health',
    semanticPromotion: 'tap',
    retention: { episodicDays: 180, packetCacheMinutes: 15 },
    approvalPolicy: { externalSend: 'tap', stateChange: 'tap', spendUsdAbove: 0 },
    maxToolCalls: 60,
  },
  projects: {
    scope: 'projects',
    purpose: 'Projects: Paperclip/Multica/GitHub/OpenProject work and delegation.',
    sources: [
      { source: 'paperclip', access: 'read', domain: 'companies', requiredDomain: 'companies' },
      { source: 'github', access: 'read', domain: 'code', requiredDomain: 'code' },
      { source: 'openproject', access: 'read', domain: 'projects', requiredDomain: 'projects' },
      { source: 'delegation', access: 'read', requiredScope: 'delegate' },
      { source: 'calendar', access: 'read', requiredScope: 'calendar' },
      { source: 'memory', access: 'read' },
      // Project documents: knowledge recall is grant-checked before
      // fetch; only non-private scopes carry this source.
      { source: 'knowledge', access: 'read', requiredScope: 'memory' },
    ],
    tools: [
      { tool: 'report_get', maxCalls: 10, approval: 'none', requiredScope: 'report' },
      { tool: 'briefing_get', maxCalls: 10, approval: 'none', requiredScope: 'report' },
      ...READ_TOOLS,
      { tool: 'calendar_create_event', maxCalls: 10, approval: 'none', requiredScope: 'calendar' },
      { tool: 'calendar_sync', maxCalls: 5, approval: 'none', requiredScope: 'calendar' },
      ...REMINDER_WRITE_TOOLS,
      { tool: 'delegate_list', maxCalls: 20, approval: 'none', requiredScope: 'delegate' },
      // External/state-changing: prepare-and-tap by default. Setting
      // autonomyPerTask.delegate_create='autonomous' at mint (P1c GUI)
      // is the explicit opt-in to direct execution.
      { tool: 'delegate_create', maxCalls: 5, approval: 'tap', requiredScope: 'delegate' },
      ...APPROVAL_TOOLS,
    ],
    destinations: [{ dest: 'chat' }, { dest: 'briefing-webhook' }],
    modelCeiling: 'cloud-allowed',
    readPartitions: [
      { partition: 'projects' },
      { partition: 'domain:code', requiredDomain: 'code' },
      { partition: 'domain:projects', requiredDomain: 'projects' },
      { partition: 'domain:companies', requiredDomain: 'companies' },
    ],
    writePartition: 'projects',
    semanticPromotion: 'tap',
    retention: { episodicDays: 730, packetCacheMinutes: 15 },
    approvalPolicy: { externalSend: 'tap', stateChange: 'voice-allowed-kinds', spendUsdAbove: 0 },
    maxToolCalls: 120,
  },
  family: {
    scope: 'family',
    purpose: 'Family: shared log, packages, family calendar and drafts.',
    requiredDomain: 'family',
    sources: [
      { source: 'family-log', access: 'read', domain: 'family', requiredDomain: 'family' },
      { source: 'calendar', access: 'read', requiredScope: 'calendar' },
      { source: 'memory', access: 'read' },
    ],
    tools: [
      ...READ_TOOLS,
      { tool: 'calendar_create_event', maxCalls: 10, approval: 'none', requiredScope: 'calendar' },
      ...REMINDER_WRITE_TOOLS,
      ...APPROVAL_TOOLS,
    ],
    destinations: [{ dest: 'chat' }, { dest: 'email-draft' }],
    modelCeiling: 'local-only',
    readPartitions: [
      { partition: 'family' },
      { partition: 'domain:family', requiredDomain: 'family' },
    ],
    writePartition: 'family',
    semanticPromotion: 'tap',
    retention: { episodicDays: 180, packetCacheMinutes: 15 },
    approvalPolicy: { externalSend: 'tap', stateChange: 'tap', spendUsdAbove: 0 },
    maxToolCalls: 60,
  },
  personal: {
    scope: 'personal',
    purpose: 'Personal: calendar, reminders, commitments, preferences.',
    sources: [
      { source: 'calendar', access: 'read', requiredScope: 'calendar' },
      { source: 'reminders', access: 'read', requiredScope: 'reminders' },
      { source: 'approvals', access: 'read', requiredScope: 'domain-write' },
      { source: 'memory', access: 'read' },
    ],
    tools: [
      { tool: 'briefing_get', maxCalls: 10, approval: 'none', requiredScope: 'report' },
      ...READ_TOOLS,
      { tool: 'calendar_create_event', maxCalls: 10, approval: 'none', requiredScope: 'calendar' },
      { tool: 'calendar_sync', maxCalls: 5, approval: 'none', requiredScope: 'calendar' },
      ...REMINDER_WRITE_TOOLS,
      ...APPROVAL_TOOLS,
    ],
    destinations: [{ dest: 'chat' }, { dest: 'email-draft' }],
    modelCeiling: 'lan',
    readPartitions: [
      { partition: 'personal' },
      { partition: 'persona:secretary' },
      { partition: 'shared' },
    ],
    writePartition: 'personal',
    semanticPromotion: 'tap',
    retention: { episodicDays: 365, packetCacheMinutes: 15 },
    approvalPolicy: { externalSend: 'tap', stateChange: 'voice-allowed-kinds', spendUsdAbove: 0 },
    maxToolCalls: 80,
  },
  'side-conversation': {
    scope: 'side-conversation',
    purpose: 'Side conversation: direct agent use, side memory only.',
    sources: [{ source: 'memory', access: 'read' }],
    tools: [
      { tool: 'secretary_remember_preference', maxCalls: 10, approval: 'none', requiredScope: 'memory' },
    ],
    destinations: [{ dest: 'chat' }],
    modelCeiling: 'lan',
    readPartitions: [{ partition: 'side-conversation' }],
    writePartition: 'side-conversation',
    semanticPromotion: 'tap',
    retention: { episodicDays: 365, packetCacheMinutes: 15 },
    approvalPolicy: { externalSend: 'tap', stateChange: 'tap', spendUsdAbove: 0 },
    maxToolCalls: 20,
  },
  briefing: {
    scope: 'briefing',
    purpose: 'Scheduled briefing: union of templated scopes, packet-tagged per section.',
    sources: [
      { source: 'paperclip', access: 'read', domain: 'companies', requiredDomain: 'companies' },
      { source: 'github', access: 'read', domain: 'code', requiredDomain: 'code' },
      { source: 'openproject', access: 'read', domain: 'projects', requiredDomain: 'projects' },
      { source: 'fitdjinn', access: 'read', domain: 'health', requiredDomain: 'health' },
      { source: 'boltbooks', access: 'read', domain: 'finance', requiredDomain: 'finance' },
      { source: 'bokbot', access: 'read', domain: 'farm', requiredDomain: 'farm' },
      { source: 'ironcladgrants', access: 'read', domain: 'grants', requiredDomain: 'grants' },
      { source: 'delegation', access: 'read', requiredScope: 'delegate' },
      { source: 'calendar', access: 'read', requiredScope: 'calendar' },
      { source: 'reminders', access: 'read', requiredScope: 'reminders' },
      { source: 'approvals', access: 'read', requiredScope: 'domain-write' },
      { source: 'memory', access: 'read' },
      { source: 'knowledge', access: 'read', requiredScope: 'memory' },
    ],
    tools: [
      { tool: 'briefing_get', maxCalls: 5, approval: 'none', requiredScope: 'report' },
      { tool: 'report_get', maxCalls: 5, approval: 'none', requiredScope: 'report' },
      { tool: 'calendar_list', maxCalls: 10, approval: 'none', requiredScope: 'calendar' },
      { tool: 'reminders_list', maxCalls: 10, approval: 'none', requiredScope: 'reminders' },
      { tool: 'approvals_list', maxCalls: 10, approval: 'none', requiredScope: 'domain-write' },
    ],
    destinations: [{ dest: 'chat' }, { dest: 'briefing-webhook' }],
    modelCeiling: 'lan',
    readPartitions: [
      { partition: 'briefing' },
      { partition: 'personal' },
      { partition: 'projects' },
      { partition: 'health', requiredDomain: 'health' },
      { partition: 'family', requiredDomain: 'family' },
      { partition: 'domain:health', requiredDomain: 'health' },
      { partition: 'domain:code', requiredDomain: 'code' },
      { partition: 'domain:projects', requiredDomain: 'projects' },
      { partition: 'shared' },
    ],
    writePartition: 'briefing',
    semanticPromotion: 'never',
    retention: { episodicDays: 90, packetCacheMinutes: 15 },
    approvalPolicy: { externalSend: 'tap', stateChange: 'tap', spendUsdAbove: 0 },
    maxToolCalls: 40,
  },
};

export const DEFAULT_MANIFEST_TTL_HOURS = 12;
export const MAX_MANIFEST_TTL_HOURS = 24 * 7;

function normalizeScopes(scopes?: string[]): string[] {
  return (scopes ?? []).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
}

export function hasFeatureScope(scopes: string[] | undefined, feature: string): boolean {
  const n = normalizeScopes(scopes);
  if (n.includes('*')) return true;
  switch (feature) {
    case 'calendar':
    case 'reminders':
    case 'delegate':
      return n.includes(feature) && n.includes('persona:secretary');
    case 'domain-write':
      return n.includes('domain-write') && n.includes('persona:secretary');
    case 'memory':
      return n.includes('chat') || n.includes('persona:secretary');
    default:
      return n.includes(feature);
  }
}

function hasDomainGrant(scopes: string[] | undefined, domain: string): boolean {
  const granted = grantedDomainScopes(scopes);
  return granted.includes('*') || granted.includes(domain.toLowerCase());
}

// ---------------------------------------------------------------------------
// Signing key (server-held; never leaves the box, never in a manifest)
// ---------------------------------------------------------------------------

const keyCache = new Map<string, string>();

export function resolveManifestSigningKey(explicit?: string): string {
  const fromEnv = explicit?.trim() || process.env.ELUVIX_SECRETARY_MANIFEST_KEY?.trim();
  if (fromEnv) return fromEnv;
  const { configDir } = getAppPaths('eluvix');
  const keyPath = path.join(configDir, 'secretary-manifest.key');
  const cached = keyCache.get(keyPath);
  if (cached) return cached;
  try {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    if (existing.length >= 32) {
      keyCache.set(keyPath, existing);
      return existing;
    }
  } catch { /* generate below */ }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(keyPath, generated, { mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch { /* non-POSIX */ }
  keyCache.set(keyPath, generated);
  return generated;
}

function unsignedManifest(manifest: ScopeManifest): Record<string, unknown> {
  const { signature: _signature, ...rest } = manifest;
  return rest as unknown as Record<string, unknown>;
}

export function signManifest(manifest: ScopeManifest, signingKey?: string): string {
  const key = resolveManifestSigningKey(signingKey);
  return crypto
    .createHmac('sha256', key)
    .update(canonicalJsonStringify(unsignedManifest(manifest)), 'utf8')
    .digest('hex');
}

export function verifyManifestSignature(manifest: ScopeManifest, signingKey?: string): boolean {
  if (!manifest || typeof manifest.signature !== 'string' || !manifest.signature) return false;
  const expected = signManifest(manifest, signingKey);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(manifest.signature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function newManifestId(now: Date): string {
  const time = now.getTime().toString(36).padStart(9, '0');
  const rand = crypto.randomBytes(10).toString('hex');
  return `mft_${time}${rand}`;
}

// ---------------------------------------------------------------------------
// Store (substrate interface; builtin SQLite now, ownership/RLS-shaped)
// ---------------------------------------------------------------------------

export interface ManifestRecord {
  manifest: ScopeManifest;
  closedAt: string | null;
}

export interface ManifestStore {
  put(manifest: ScopeManifest): void;
  /** Owner-scoped read: another user's manifest reads as absent. */
  get(id: string, ownerId: string): ManifestRecord | null;
  close(id: string, ownerId: string, closedAt: string): boolean;
  listByOwner(ownerId: string, limit?: number): ManifestRecord[];
}

export function createInMemoryManifestStore(): ManifestStore {
  const rows = new Map<string, ManifestRecord>();
  return {
    put(manifest) {
      rows.set(manifest.id, { manifest, closedAt: rows.get(manifest.id)?.closedAt ?? null });
    },
    get(id, ownerId) {
      const row = rows.get(id);
      return row && row.manifest.ownerId === ownerId ? row : null;
    },
    close(id, ownerId, closedAt) {
      const row = rows.get(id);
      if (!row || row.manifest.ownerId !== ownerId || row.closedAt) return false;
      row.closedAt = closedAt;
      return true;
    },
    listByOwner(ownerId, limit = 50) {
      return [...rows.values()]
        .filter((r) => r.manifest.ownerId === ownerId)
        .slice(-Math.max(1, Math.min(500, limit)));
    },
  };
}

export function createDbManifestStore(db: SqliteDb = getDb()): ManifestStore {
  return {
    put(manifest) {
      db.prepare(
        `INSERT INTO secretary_manifests
           (id, owner_id, scope, manifest_json, signature, parent_id, created_at, expires_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(id) DO UPDATE SET manifest_json=excluded.manifest_json,
           signature=excluded.signature, expires_at=excluded.expires_at`
      ).run(
        manifest.id,
        manifest.ownerId,
        manifest.scope,
        JSON.stringify(manifest),
        manifest.signature,
        manifest.parentManifestId ?? null,
        manifest.createdAt,
        manifest.expiresAt
      );
    },
    get(id, ownerId) {
      const row = db
        .prepare('SELECT manifest_json, closed_at FROM secretary_manifests WHERE id = ? AND owner_id = ?')
        .get(id, ownerId) as { manifest_json?: string; closed_at?: string | null } | undefined;
      if (!row?.manifest_json) return null;
      return { manifest: JSON.parse(row.manifest_json) as ScopeManifest, closedAt: row.closed_at ?? null };
    },
    close(id, ownerId, closedAt) {
      const info = db
        .prepare(
          'UPDATE secretary_manifests SET closed_at = ? WHERE id = ? AND owner_id = ? AND closed_at IS NULL'
        )
        .run(closedAt, id, ownerId);
      return Number(info?.changes ?? 0) > 0;
    },
    listByOwner(ownerId, limit = 50) {
      const rows = db
        .prepare(
          'SELECT manifest_json, closed_at FROM secretary_manifests WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?'
        )
        .all(ownerId, Math.max(1, Math.min(500, limit))) as Array<{
        manifest_json: string;
        closed_at: string | null;
      }>;
      return rows.map((r) => ({
        manifest: JSON.parse(r.manifest_json) as ScopeManifest,
        closedAt: r.closed_at ?? null,
      }));
    },
  };
}

// ---------------------------------------------------------------------------
// Mint / close / switch / child
// ---------------------------------------------------------------------------

export interface MintManifestInput {
  identity: ManifestIdentity;
  scope: ScopeId;
  purpose?: string;
  ttlHours?: number;
  autonomyPerTask?: Record<string, AutonomyMode>;
  /**
   * Owner-persisted autonomy defaults (Phase 1c console), applied at
   * mint under any explicit `autonomyPerTask` (explicit wins per
   * task). Absent task = locked default `prepare-and-tap`, enforced
   * by `checkToolGrant`. Callers load via `getAutonomyDefaults`.
   */
  autonomyDefaults?: Record<string, AutonomyMode>;
  /** Narrowing only: requested sources/tools intersect the template. */
  requestedSources?: string[];
  requestedTools?: string[];
  modelCeiling?: ModelCeiling;
  maxDailySpendUsd?: number;
  template?: ScopeTemplate;
  now?: Date;
  signingKey?: string;
  store?: ManifestStore;
  /** Set false in pure unit tests; production paths audit (default). */
  audit?: boolean;
}

export interface MintManifestResult {
  manifest: ScopeManifest;
  /** Grants dropped by intersection, named explicitly (never silent). */
  notices: string[];
}

function auditManifest(
  action: string,
  manifest: Pick<ScopeManifest, 'id' | 'ownerId' | 'scope'>,
  details: Record<string, unknown>,
  enabled: boolean
): void {
  if (!enabled) return;
  recordAuditEvent({
    actorId: manifest.ownerId,
    actorRole: 'secretary',
    action,
    resourceType: 'secretary-manifest',
    resourceId: manifest.id,
    details: { scope: manifest.scope, ...details },
  });
}

export function mintScopeManifest(input: MintManifestInput): MintManifestResult {
  const now = input.now ?? new Date();
  const userId = String(input.identity?.userId || '').trim();
  if (!userId || /\s/.test(userId) || userId.includes('::')) {
    throw new ManifestError('invalid_input', 'Manifest mint requires a proved user identity.');
  }
  const scope = String(input.scope || '').trim().toLowerCase();
  const template = input.template ?? SCOPE_TEMPLATES[scope];
  if (!template) {
    throw new ManifestError('unknown_scope', `Unknown secretary scope: ${scope || '(empty)'}`);
  }
  const scopes = input.identity.scopes;
  const notices: string[] = [];

  if (template.requiredDomain && !hasDomainGrant(scopes, template.requiredDomain)) {
    const message =
      `Scope '${scope}' requires the domain:${template.requiredDomain} grant; ` +
      'refusing to mint a downgraded private-scope manifest. Ask the user to grant it or switch scope.';
    auditManifest(
      'secretary.manifest.denied',
      { id: 'unminted', ownerId: userId, scope },
      { reason: 'scope_not_granted', requiredDomain: template.requiredDomain },
      input.audit !== false
    );
    throw new ManifestError('scope_not_granted', message, [message]);
  }

  const requestedSources = input.requestedSources?.map((s) => s.trim().toLowerCase());
  const readableSources: SourceGrant[] = [];
  for (const src of template.sources) {
    if (requestedSources && !requestedSources.includes(src.source)) continue;
    if (src.requiredDomain && !hasDomainGrant(scopes, src.requiredDomain)) {
      notices.push(`source ${src.source} dropped: domain:${src.requiredDomain} not granted`);
      continue;
    }
    if (src.requiredScope && !hasFeatureScope(scopes, src.requiredScope)) {
      notices.push(`source ${src.source} dropped: ${src.requiredScope} scope not granted`);
      continue;
    }
    const { requiredDomain: _rd, requiredScope: _rs, ...grant } = src;
    readableSources.push(grant);
  }

  const requestedTools = input.requestedTools?.map((t) => t.trim());
  const callableTools: ToolGrant[] = [];
  for (const tool of template.tools) {
    if (requestedTools && !requestedTools.includes(tool.tool)) continue;
    if (tool.requiredScope && !hasFeatureScope(scopes, tool.requiredScope)) {
      notices.push(`tool ${tool.tool} dropped: ${tool.requiredScope} scope not granted`);
      continue;
    }
    const { requiredScope: _rs, ...grant } = tool;
    callableTools.push(grant);
  }

  const readPartitions: string[] = [];
  for (const part of template.readPartitions) {
    if (part.requiredDomain && !hasDomainGrant(scopes, part.requiredDomain)) {
      notices.push(`partition ${part.partition} dropped: domain:${part.requiredDomain} not granted`);
      continue;
    }
    readPartitions.push(part.partition);
  }

  const ttlHours = Math.min(
    MAX_MANIFEST_TTL_HOURS,
    Math.max(0.05, input.ttlHours ?? DEFAULT_MANIFEST_TTL_HOURS)
  );
  const ceiling =
    input.modelCeiling &&
    MODEL_CEILING_RANK[input.modelCeiling] < MODEL_CEILING_RANK[template.modelCeiling]
      ? input.modelCeiling
      : template.modelCeiling;
  if (input.modelCeiling && input.modelCeiling !== ceiling) {
    notices.push(
      `modelCeiling ${input.modelCeiling} refused: template ceiling is ${template.modelCeiling} (mint can only narrow)`
    );
  }

  const autonomyPerTask: Record<string, AutonomyMode> = {};
  // Owner defaults first, explicit mint-time autonomy wins per task.
  for (const [task, mode] of Object.entries(input.autonomyDefaults ?? {})) {
    if (mode === 'prepare-and-tap' || mode === 'autonomous' || mode === 'read-only') {
      autonomyPerTask[task] = mode;
    } else {
      notices.push(`autonomy default for ${task} ignored: unknown mode ${String(mode)}`);
    }
  }
  for (const [task, mode] of Object.entries(input.autonomyPerTask ?? {})) {
    if (mode === 'prepare-and-tap' || mode === 'autonomous' || mode === 'read-only') {
      autonomyPerTask[task] = mode;
    } else {
      notices.push(`autonomy for ${task} ignored: unknown mode ${String(mode)}`);
    }
  }

  const manifest: ScopeManifest = {
    id: newManifestId(now),
    ownerId: userId,
    userId,
    scope,
    purpose: (input.purpose || template.purpose).slice(0, 500),
    readableSources,
    callableTools,
    outputDestinations: template.destinations.map((d) => ({ ...d })),
    modelCeiling: ceiling,
    memory: {
      readPartitions,
      writePartition: template.writePartition,
      semanticPromotion: template.semanticPromotion,
    },
    retention: { ...template.retention },
    approvalPolicy: { ...template.approvalPolicy },
    autonomyPerTask,
    budget: {
      ...(typeof input.maxDailySpendUsd === 'number' && input.maxDailySpendUsd >= 0
        ? { maxDailySpendUsd: input.maxDailySpendUsd }
        : {}),
      maxToolCalls: template.maxToolCalls,
    },
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlHours * 3_600_000).toISOString(),
    signature: '',
  };
  manifest.signature = signManifest(manifest, input.signingKey);
  (input.store ?? createDbManifestStore()).put(manifest);
  auditManifest(
    'secretary.manifest.minted',
    manifest,
    {
      modelCeiling: manifest.modelCeiling,
      sources: readableSources.map((s) => s.source),
      tools: callableTools.map((t) => t.tool),
      partitions: readPartitions,
      autonomyPerTask,
      expiresAt: manifest.expiresAt,
      notices,
    },
    input.audit !== false
  );
  return { manifest, notices };
}

export function closeScopeManifest(input: {
  id: string;
  ownerId: string;
  store?: ManifestStore;
  now?: Date;
  audit?: boolean;
}): { closed: boolean; manifest: ScopeManifest } {
  const store = input.store ?? createDbManifestStore();
  const record = store.get(input.id, input.ownerId);
  if (!record) {
    throw new ManifestError('not_found', `Manifest not found for this owner: ${input.id}`);
  }
  const closedAt = (input.now ?? new Date()).toISOString();
  const closed = store.close(input.id, input.ownerId, closedAt);
  if (closed) {
    auditManifest(
      'secretary.manifest.closed',
      record.manifest,
      { closedAt },
      input.audit !== false
    );
  }
  return { closed, manifest: record.manifest };
}

/** Scope switch = close current + mint new. Packets do not carry over. */
export function switchScopeManifest(input: {
  current: ScopeManifest;
  identity: ManifestIdentity;
  scope: ScopeId;
  purpose?: string;
  ttlHours?: number;
  autonomyPerTask?: Record<string, AutonomyMode>;
  autonomyDefaults?: Record<string, AutonomyMode>;
  now?: Date;
  signingKey?: string;
  store?: ManifestStore;
  audit?: boolean;
}): MintManifestResult & { closedManifestId: string; droppedSources: string[] } {
  const store = input.store ?? createDbManifestStore();
  closeScopeManifest({
    id: input.current.id,
    ownerId: input.identity.userId,
    store,
    now: input.now,
    audit: input.audit,
  });
  const minted = mintScopeManifest({ ...input, store });
  const kept = new Set(minted.manifest.readableSources.map((s) => s.source));
  const droppedSources = input.current.readableSources
    .map((s) => s.source)
    .filter((s) => !kept.has(s));
  return { ...minted, closedManifestId: input.current.id, droppedSources };
}

export function assertManifestSubset(child: ScopeManifest, parent: ScopeManifest): void {
  const widenings: string[] = [];
  if (child.ownerId !== parent.ownerId) widenings.push('owner differs from parent');
  const parentSources = new Set(parent.readableSources.map((s) => s.source));
  for (const s of child.readableSources) {
    if (!parentSources.has(s.source)) widenings.push(`source ${s.source} not in parent`);
  }
  const parentTools = new Map(parent.callableTools.map((t) => [t.tool, t]));
  for (const t of child.callableTools) {
    const p = parentTools.get(t.tool);
    if (!p) widenings.push(`tool ${t.tool} not in parent`);
    else if (t.maxCalls > p.maxCalls) widenings.push(`tool ${t.tool} maxCalls widened`);
  }
  const parentPartitions = new Set(parent.memory.readPartitions);
  for (const p of child.memory.readPartitions) {
    if (!parentPartitions.has(p)) widenings.push(`partition ${p} not in parent`);
  }
  if (MODEL_CEILING_RANK[child.modelCeiling] > MODEL_CEILING_RANK[parent.modelCeiling]) {
    widenings.push(`modelCeiling widened to ${child.modelCeiling}`);
  }
  if (child.budget.maxToolCalls > parent.budget.maxToolCalls) {
    widenings.push('budget.maxToolCalls widened');
  }
  if (
    parent.budget.maxDailySpendUsd !== undefined &&
    (child.budget.maxDailySpendUsd === undefined ||
      child.budget.maxDailySpendUsd > parent.budget.maxDailySpendUsd)
  ) {
    widenings.push('budget.maxDailySpendUsd widened');
  }
  if (Date.parse(child.expiresAt) > Date.parse(parent.expiresAt)) {
    widenings.push('expiry extends beyond parent');
  }
  if (widenings.length > 0) {
    throw new ManifestError(
      'subset_violation',
      `Child manifest is not a subset of its parent: ${widenings.join('; ')}`,
      widenings
    );
  }
}

export function mintChildManifest(input: {
  parent: ScopeManifest;
  identity: ManifestIdentity;
  requestedSources?: string[];
  requestedTools?: string[];
  modelCeiling?: ModelCeiling;
  ttlHours?: number;
  maxDailySpendUsd?: number;
  purpose?: string;
  now?: Date;
  signingKey?: string;
  store?: ManifestStore;
  audit?: boolean;
}): MintManifestResult {
  const now = input.now ?? new Date();
  if (input.identity.userId !== input.parent.ownerId) {
    throw new ManifestError('forbidden', 'Child manifest owner must match the parent owner.');
  }
  if (Date.parse(input.parent.expiresAt) <= now.getTime()) {
    throw new ManifestError('expired', 'Parent manifest has expired; re-mint before delegating.');
  }
  // Re-mint from the parent scope template, then clamp every dimension
  // to the parent and prove subset-ness before persisting.
  const parentTtlHours = Math.max(
    0.05,
    (Date.parse(input.parent.expiresAt) - now.getTime()) / 3_600_000
  );
  const minted = mintScopeManifest({
    identity: input.identity,
    scope: input.parent.scope,
    purpose: input.purpose || `Delegated child of ${input.parent.id}: ${input.parent.purpose}`,
    ttlHours: Math.min(input.ttlHours ?? parentTtlHours, parentTtlHours),
    requestedSources: input.requestedSources,
    requestedTools: input.requestedTools,
    modelCeiling: input.modelCeiling,
    maxDailySpendUsd: input.maxDailySpendUsd ?? input.parent.budget.maxDailySpendUsd,
    autonomyPerTask: { ...input.parent.autonomyPerTask },
    now,
    signingKey: input.signingKey,
    store: createInMemoryManifestStore(),
    audit: false,
  });
  const child = minted.manifest;
  const parentSources = new Set(input.parent.readableSources.map((s) => s.source));
  child.readableSources = child.readableSources.filter((s) => parentSources.has(s.source));
  const parentTools = new Map(input.parent.callableTools.map((t) => [t.tool, t]));
  child.callableTools = child.callableTools
    .filter((t) => parentTools.has(t.tool))
    .map((t) => ({ ...t, maxCalls: Math.min(t.maxCalls, parentTools.get(t.tool)!.maxCalls) }));
  const parentPartitions = new Set(input.parent.memory.readPartitions);
  child.memory.readPartitions = child.memory.readPartitions.filter((p) => parentPartitions.has(p));
  if (MODEL_CEILING_RANK[child.modelCeiling] > MODEL_CEILING_RANK[input.parent.modelCeiling]) {
    child.modelCeiling = input.parent.modelCeiling;
  }
  child.budget.maxToolCalls = Math.min(child.budget.maxToolCalls, input.parent.budget.maxToolCalls);
  child.parentManifestId = input.parent.id;
  child.signature = signManifest(child, input.signingKey);
  assertManifestSubset(child, input.parent);
  (input.store ?? createDbManifestStore()).put(child);
  auditManifest(
    'secretary.manifest.minted',
    child,
    { parentManifestId: input.parent.id, modelCeiling: child.modelCeiling },
    input.audit !== false
  );
  return { manifest: child, notices: minted.notices };
}

/** Load + verify a manifest for its owner; fails closed on any defect. */
export function loadManifestForOwner(input: {
  id: string;
  ownerId: string;
  store?: ManifestStore;
  signingKey?: string;
  now?: Date;
}): ScopeManifest {
  const record = (input.store ?? createDbManifestStore()).get(input.id, input.ownerId);
  if (!record) {
    throw new ManifestError('not_found', `Manifest not found for this owner: ${input.id}`);
  }
  if (!verifyManifestSignature(record.manifest, input.signingKey)) {
    throw new ManifestError('bad_signature', 'Manifest signature verification failed.');
  }
  if (record.closedAt) {
    throw new ManifestError('closed', 'Manifest is closed; mint a new one for this scope.');
  }
  const now = input.now ?? new Date();
  if (Date.parse(record.manifest.expiresAt) <= now.getTime()) {
    throw new ManifestError('expired', 'Manifest has expired; re-mint for this scope.');
  }
  return record.manifest;
}

export function isManifestActive(
  manifest: ScopeManifest,
  now: Date = new Date(),
  signingKey?: string
): boolean {
  return (
    verifyManifestSignature(manifest, signingKey) &&
    Date.parse(manifest.expiresAt) > now.getTime()
  );
}

/**
 * Re-intersect a stored/supplied manifest with the presenting
 * credential's scopes (Greptile P1: reused manifests bypassed key
 * limits). Two keys may share a userId with different domain/feature
 * grants; a manifest minted by the broader key must not widen the
 * narrower one. Private scopes fail closed when their domain grant is
 * absent (same rule as mint); other grants the credential cannot prove
 * are dropped with notices. The narrowed copy is re-signed server-side
 * under the same manifest id (tool-budget counters key on the id);
 * the stored manifest is unchanged, so every reuse re-intersects.
 */
export function intersectManifestWithCredential(input: {
  manifest: ScopeManifest;
  scopes?: string[];
  signingKey?: string;
}): MintManifestResult {
  const { manifest, scopes } = input;
  const template = SCOPE_TEMPLATES[manifest.scope];
  const notices: string[] = [];
  if (template?.requiredDomain && !hasDomainGrant(scopes, template.requiredDomain)) {
    const message =
      `Manifest ${manifest.id} is scope '${manifest.scope}', which requires the ` +
      `domain:${template.requiredDomain} grant this credential does not hold; refusing reuse.`;
    throw new ManifestError('scope_not_granted', message, [message]);
  }
  const templateSources = new Map((template?.sources ?? []).map((s) => [s.source, s]));
  const readableSources = manifest.readableSources.filter((grant) => {
    const t = templateSources.get(grant.source);
    const requiredDomain = t?.requiredDomain ?? grant.domain;
    if (requiredDomain && !hasDomainGrant(scopes, requiredDomain)) {
      notices.push(`source ${grant.source} dropped on reuse: domain:${requiredDomain} not granted`);
      return false;
    }
    if (t?.requiredScope && !hasFeatureScope(scopes, t.requiredScope)) {
      notices.push(`source ${grant.source} dropped on reuse: ${t.requiredScope} scope not granted`);
      return false;
    }
    if (!t && !(scopes ?? []).includes('*')) {
      notices.push(`source ${grant.source} dropped on reuse: not in the ${manifest.scope} template`);
      return false;
    }
    return true;
  });
  const templateTools = new Map((template?.tools ?? []).map((t) => [t.tool, t]));
  const callableTools = manifest.callableTools.filter((grant) => {
    const t = templateTools.get(grant.tool);
    if (t?.requiredScope && !hasFeatureScope(scopes, t.requiredScope)) {
      notices.push(`tool ${grant.tool} dropped on reuse: ${t.requiredScope} scope not granted`);
      return false;
    }
    if (!t && !(scopes ?? []).includes('*')) {
      notices.push(`tool ${grant.tool} dropped on reuse: not in the ${manifest.scope} template`);
      return false;
    }
    return true;
  });
  const templatePartitions = new Map(
    (template?.readPartitions ?? []).map((p) => [p.partition, p])
  );
  const partitionDomain = (partition: string): string | undefined =>
    templatePartitions.get(partition)?.requiredDomain ??
    (partition.startsWith('domain:')
      ? partition.slice('domain:'.length)
      : partition === 'health' || partition === 'family'
        ? partition
        : undefined);
  const readPartitions = manifest.memory.readPartitions.filter((partition) => {
    const domain = partitionDomain(partition);
    if (domain && !hasDomainGrant(scopes, domain)) {
      notices.push(`partition ${partition} dropped on reuse: domain:${domain} not granted`);
      return false;
    }
    return true;
  });
  const writeDomain = partitionDomain(manifest.memory.writePartition);
  if (writeDomain && !hasDomainGrant(scopes, writeDomain)) {
    const message =
      `Manifest ${manifest.id} writes to the '${manifest.memory.writePartition}' partition, ` +
      `which requires domain:${writeDomain}; refusing reuse under this credential.`;
    throw new ManifestError('scope_not_granted', message, [message]);
  }
  if (notices.length === 0) return { manifest, notices };
  const narrowed: ScopeManifest = {
    ...manifest,
    readableSources,
    callableTools,
    memory: { ...manifest.memory, readPartitions },
    signature: '',
  };
  narrowed.signature = signManifest(narrowed, input.signingKey);
  return { manifest: narrowed, notices };
}

/**
 * Project rows to a source grant's field limit (e.g. health calendar
 * grants only title/startsAt/endsAt — notes/location/remoteHref must
 * not reach the model). No manifest or no field limit = rows unchanged.
 */
export function projectSourceFields<T extends Record<string, unknown>>(
  manifest: ScopeManifest | undefined,
  source: string,
  rows: T[]
): Array<Partial<T>> {
  const fields = manifest?.readableSources.find((s) => s.source === source)?.fields;
  if (!fields || fields.length === 0) return rows;
  return rows.map((row) => {
    const projected: Partial<T> = {};
    for (const field of fields) {
      if (field in row) projected[field as keyof T] = row[field as keyof T];
    }
    return projected;
  });
}

// ---------------------------------------------------------------------------
// Per-manifest tool-call budget (persisted; Greptile P1: tool limits
// reset between turns). Counters live in secretary_manifest_tool_calls
// keyed by manifest id, charged atomically BEFORE execution so per-tool
// maxCalls and budget.maxToolCalls hold across requests/turns reusing
// the same manifest. A failed execution still consumes its charge:
// the budget is an abuse limit, not a success counter.
// ---------------------------------------------------------------------------

function ensureToolCallTable(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS secretary_manifest_tool_calls (
      manifest_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (manifest_id, tool)
    );
  `);
}

export function loadManifestToolCallCounts(
  manifestId: string,
  db: SqliteDb = getDb()
): Record<string, number> {
  ensureToolCallTable(db);
  const rows = db
    .prepare('SELECT tool, calls FROM secretary_manifest_tool_calls WHERE manifest_id = ?')
    .all(manifestId) as Array<{ tool: string; calls: number }>;
  return Object.fromEntries(rows.map((r) => [r.tool, Number(r.calls) || 0]));
}

export type ToolChargeVerdict =
  | { allowed: true; counts: Record<string, number> }
  | { allowed: false; code: 'tool_budget_exceeded'; message: string; counts: Record<string, number> };

/**
 * Atomically check + charge one tool call against the manifest's
 * per-tool maxCalls and total budget. BEGIN IMMEDIATE serializes
 * concurrent requests reusing the same manifest id.
 */
export function chargeManifestToolCall(
  manifest: ScopeManifest,
  tool: string,
  db: SqliteDb = getDb()
): ToolChargeVerdict {
  ensureToolCallTable(db);
  const grant = manifest.callableTools.find((t) => t.tool === tool);
  db.exec('BEGIN IMMEDIATE');
  try {
    const counts = loadManifestToolCallCounts(manifest.id, db);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (!grant || (counts[tool] ?? 0) >= grant.maxCalls || total >= manifest.budget.maxToolCalls) {
      db.exec('ROLLBACK');
      return {
        allowed: false,
        code: 'tool_budget_exceeded',
        message: `Tool '${tool}' call budget exhausted under manifest ${manifest.id}.`,
        counts,
      };
    }
    db.prepare(
      `INSERT INTO secretary_manifest_tool_calls (manifest_id, tool, calls)
       VALUES (?, ?, 1)
       ON CONFLICT(manifest_id, tool) DO UPDATE SET calls = calls + 1`
    ).run(manifest.id, tool);
    db.exec('COMMIT');
    counts[tool] = (counts[tool] ?? 0) + 1;
    return { allowed: true, counts };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already committed/rolled back */ }
    throw err;
  }
}
