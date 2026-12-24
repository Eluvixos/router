/**
 * Secretary memory core (Phase 1b) — episodic capture, tap-gated
 * semantic promotion, procedural rules, debrief backlog, forget-on-word.
 *
 * Locked decisions (2026-12-23): the brain is the user's memory,
 * strictly per-user; Supabase-or-further later behind this interface,
 * builtin SQLite now with an ownership/RLS-shaped schema (every row
 * owner_id + scope, every query predicated on both). Remember
 * everything episodically; durable facts promote only on a tap;
 * forget is a word that verifiably deletes. Uncertainty goes to a
 * debrief backlog surfaced at idle moments / briefing footer, never
 * mid-task. Local-first: extraction is deterministic/heuristic plus an
 * optional local-model hook (no live calls shipped; mocked in tests),
 * embeddings likewise a local-model hook interface with in-process
 * cosine. Retrieval is FTS5 BM25 fused with recency/confidence.
 *
 * Server-only module (node:crypto + SQLite + guards); never import
 * from browser/client code.
 */
import crypto from 'node:crypto';
import { recordAuditEvent } from '../audit.js';
import { getDb, type SqliteDb } from '../db.js';
import { gateTextForMemory, type MemoryGateConfig } from '../guard.js';
import type { AssemblerSource, ContextPacket, PacketSensitivity } from './assembler.js';
import type { ScopeManifest } from './manifest.js';
import {
  ensureSecretaryMemorySchema,
  secretaryMemoryFtsAvailable,
} from './memory-schema.js';

export type MemoryChannel = 'tap' | 'voice' | 'api';
export type SemanticStatus = 'candidate' | 'confirmed' | 'rejected' | 'superseded';
export type ProceduralStatus = 'candidate' | 'confirmed' | 'rejected' | 'superseded';
export type DebriefKind = 'ambiguity' | 'contradiction' | 'low-confidence' | 'unexplained';
export type DebriefStatus = 'open' | 'scheduled' | 'resolved' | 'dismissed';
export type SensitiveCategory = 'health' | 'identity' | 'relationship';

export class MemoryCoreError extends Error {
  readonly code:
    | 'invalid_input'
    | 'tap_required'
    | 'not_found'
    | 'forbidden'
    | 'gate_blocked';
  constructor(code: MemoryCoreError['code'], message: string) {
    super(message);
    this.name = 'MemoryCoreError';
    this.code = code;
  }
}

export interface EpisodicRecord {
  id: string;
  ownerId: string;
  scope: string;
  manifestId: string | null;
  source: string;
  sensitivity: PacketSensitivity;
  text: string;
  metadata: Record<string, unknown>;
  capturedAt: string;
}

export interface SemanticFact {
  id: string;
  ownerId: string;
  scope: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  /** Confidence after age decay (half-life 180d since lastSeen). */
  effectiveConfidence: number;
  decayed: boolean;
  evidenceIds: string[];
  sensitiveCategory: SensitiveCategory | null;
  /** Always true in Phase 1b: no auto-confirm code path is enabled. */
  requiresTap: true;
  status: SemanticStatus;
  firstSeen: string;
  lastSeen: string;
  validityFrom: string | null;
  validityTo: string | null;
}

export interface ProceduralRule {
  id: string;
  ownerId: string;
  scope: string;
  ruleKey: string;
  ruleText: string;
  version: number;
  status: ProceduralStatus;
  evidenceIds: string[];
  conflictWith: string | null;
  createdAt: string;
}

export interface DebriefItem {
  id: string;
  ownerId: string;
  scope: string;
  kind: DebriefKind;
  evidenceIds: string[];
  question: string;
  proposedGuess: string | null;
  semantic: { subject: string; predicate: string; object: string; confidence?: number } | null;
  status: DebriefStatus;
  scheduledFor: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
}

/** Optional local-model extraction hook. No live implementation ships
 * in Phase 1b; callers may inject a local model, tests inject a mock.
 * Output is gated and lands as candidates only — never confirmed. */
export interface SemanticExtractorHook {
  id: string;
  extract(input: {
    ownerId: string;
    scope: string;
    episodic: EpisodicRecord[];
  }): Promise<Array<{
    subject: string;
    predicate: string;
    object: string;
    confidence: number;
    evidenceIds: string[];
  }>>;
}

/** Optional local-model embedding hook (same labelling as above). */
export interface LocalEmbeddingHook {
  id: string;
  embed(texts: string[]): Promise<number[][]>;
}

export const DEFAULT_RETENTION_DAYS_BY_SCOPE: Record<string, number> = {
  health: 365,
  family: 365,
  projects: 730,
  personal: 730,
  'side-conversation': 180,
  briefing: 90,
};

export const DEBRIEF_DEFAULTS = {
  /** Surface only after this many idle minutes (idle endpoint). */
  idleThresholdMinutes: 5,
  /** Briefing footer appears at/above this many open items. */
  surfaceThreshold: 1,
};

const MAX_EPISODIC_CHARS = 20_000;
const DECAY_HALF_LIFE_DAYS = 180;
const DECAYED_BELOW = 0.25;
const LOW_CONFIDENCE_BELOW = 0.65;

function newId(prefix: string, now: Date): string {
  return `${prefix}_${now.getTime().toString(36).padStart(9, '0')}${crypto.randomBytes(8).toString('hex')}`;
}

export function sensitivityForScope(scope: string): PacketSensitivity {
  if (scope === 'health') return 'health';
  if (scope === 'family') return 'private';
  return 'personal';
}

function cleanOwner(ownerId: string): string {
  const owner = String(ownerId || '').trim();
  if (!owner || /\s/.test(owner) || owner.includes('::')) {
    throw new MemoryCoreError('invalid_input', 'Memory operations require a proved owner identity.');
  }
  return owner;
}

function cleanScope(scope: string): string {
  const s = String(scope || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) {
    throw new MemoryCoreError('invalid_input', `Invalid memory scope: ${scope || '(empty)'}`);
  }
  return s;
}

function parseJsonArray(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function classifySensitiveCategory(input: {
  scope: string;
  subject: string;
  predicate: string;
  object: string;
}): SensitiveCategory | null {
  const hay = `${input.subject} ${input.predicate} ${input.object}`.toLowerCase();
  if (input.scope === 'health' || /\b(weight|blood|diagnos|medication|dose|sleep|diet|calorie|heart rate|blood pressure|allergy|condition)\b/.test(hay)) {
    return 'health';
  }
  if (/\b(mother|father|sister|brother|wife|husband|partner|spouse|friend|manager|son|daughter|family)\b/.test(hay)) {
    return 'relationship';
  }
  if (/\b(name is|born|birthday|address|lives in|passport|license|identity)\b/.test(hay) || input.predicate === 'is-named') {
    return 'identity';
  }
  return null;
}

export interface SecretaryMemoryCoreOptions {
  db?: SqliteDb;
  guardConfig?: MemoryGateConfig;
  /** Audit sink; `false` disables (pure unit tests), default records. */
  audit?: false | ((event: {
    ownerId: string;
    action: string;
    resourceId: string;
    details: Record<string, unknown>;
  }) => void);
  now?: () => Date;
}

/**
 * The memory substrate interface. Builtin SQLite implements it now;
 * a Supabase-or-further backend implements the same owner+scope
 * predicates later without changing callers.
 */
export interface SecretaryMemoryCore {
  captureEpisodic(input: CaptureEpisodicInput): CaptureResult;
  captureTurn(input: CaptureTurnInput): CaptureTurnResult;
  listEpisodic(input: { ownerId: string; scope?: string; limit?: number }): EpisodicRecord[];
  searchEpisodic(input: SearchEpisodicInput): Array<EpisodicRecord & { score: number }>;
  searchEpisodicHybrid(input: SearchEpisodicInput & {
    embeddingHook: LocalEmbeddingHook;
  }): Promise<Array<EpisodicRecord & { score: number }>>;
  indexEpisodicEmbedding(input: {
    ownerId: string;
    episodicId: string;
    hook: LocalEmbeddingHook;
  }): Promise<{ indexed: boolean; dimension: number }>;
  runRetention(input?: {
    ownerId?: string;
    retentionDaysByScope?: Record<string, number>;
    /** Restrict deletion to these scopes (manifest-scoped retention). */
    scopes?: string[];
    now?: Date;
  }): RetentionResult;
  getSemanticById(input: { ownerId: string; id: string }): SemanticFact | null;
  getProceduralById(input: { ownerId: string; id: string }): ProceduralRule | null;
  getDebriefById(input: { ownerId: string; id: string }): DebriefItem | null;
  /** Legacy /api/v1/memory DELETE parity: remove episodic copies of a legacy item. */
  deleteEpisodicForLegacyDelete(input: { ownerId: string; legacyId?: string | number; query?: string; clearAll?: boolean }): number;
  proposeSemanticCandidate(input: ProposeSemanticInput): { fact: SemanticFact; created: boolean; contradictions: string[] };
  extractSemanticCandidates(input: {
    ownerId: string;
    scope: string;
    limit?: number;
    extractor?: SemanticExtractorHook;
  }): Promise<ExtractionResult>;
  listSemantic(input: {
    ownerId: string;
    scope?: string;
    scopes?: string[];
    status?: SemanticStatus;
    includeDecayed?: boolean;
    limit?: number;
  }): SemanticFact[];
  decideSemanticCandidates(input: {
    ownerId: string;
    channel: MemoryChannel;
    decisions: Array<{ id: string; decision: 'approve' | 'reject' }>;
  }): DecideResult;
  proposeProceduralRule(input: {
    ownerId: string;
    scope: string;
    ruleKey: string;
    ruleText: string;
    evidenceIds?: string[];
  }): { rule: ProceduralRule; conflictWith: string | null };
  listProcedural(input: {
    ownerId: string;
    scope?: string;
    scopes?: string[];
    status?: ProceduralStatus;
    limit?: number;
  }): ProceduralRule[];
  decideProceduralRules(input: {
    ownerId: string;
    channel: MemoryChannel;
    decisions: Array<{ id: string; decision: 'approve' | 'reject' }>;
  }): DecideResult;
  enqueueDebrief(input: EnqueueDebriefInput): { item: DebriefItem; created: boolean };
  listDebrief(input: {
    ownerId: string;
    scope?: string;
    scopes?: string[];
    status?: DebriefStatus;
    limit?: number;
  }): DebriefItem[];
  scheduleDebrief(input: {
    ownerId: string;
    id: string;
    scheduledFor?: string;
    deferMinutes?: number;
  }): DebriefItem;
  nextDebriefItem(input: { ownerId: string; scope?: string; scopes?: string[]; now?: Date }): DebriefItem | null;
  resolveDebrief(input: {
    ownerId: string;
    id: string;
    channel: MemoryChannel;
    resolution: string;
    /** Tap-only: approve the proposed semantic guess in the same tap. */
    approveGuess?: boolean;
    dismiss?: boolean;
  }): { item: DebriefItem; candidate: SemanticFact | null };
  shouldSurfaceDebriefs(input: {
    ownerId: string;
    scope?: string;
    scopes?: string[];
    context: 'idle' | 'briefing-footer' | 'mid-task';
    idleMinutes?: number;
    idleThresholdMinutes?: number;
    surfaceThreshold?: number;
  }): { surface: boolean; openCount: number; reason: string };
  debriefBriefingFooter(input: {
    ownerId: string;
    scope?: string;
    scopes?: string[];
    surfaceThreshold?: number;
  }): string | null;
  forget(input: {
    ownerId: string;
    channel: MemoryChannel;
    id?: string;
    scope?: string;
    query?: string;
  }): ForgetResult;
  exportScope(input: { ownerId: string; scope: string }): ExportResult;
  retrievePackets(input: {
    ownerId: string;
    scopes: string[];
    query: string;
    limit?: number;
    includeDecayed?: boolean;
  }): ContextPacket[];
  fts5Available(): boolean;
}

export interface CaptureEpisodicInput {
  ownerId: string;
  scope: string;
  manifestId?: string | null;
  source: string;
  text: string;
  metadata?: Record<string, unknown>;
  capturedAt?: string;
  /** Legacy memory_items id this episode copies (exact delete linkage). */
  legacyId?: string | number;
}

export type CaptureResult =
  | { stored: true; record: EpisodicRecord; gateAction: 'remember' | 'redacted' }
  | { stored: false; gateAction: 'blocked'; rules: string[] };

export interface CaptureTurnInput {
  ownerId: string;
  scope: string;
  manifestId?: string | null;
  source?: string;
  userText: string;
  assistantText: string;
  metadata?: Record<string, unknown>;
}

export interface CaptureTurnResult {
  record: EpisodicRecord;
  /** Gated texts safe for provider remember(): PII redacted, an
   * injection side replaced by a placeholder — never skip-or-raw. */
  gatedUserText: string;
  gatedAssistantText: string;
  userGateAction: 'remember' | 'redacted' | 'blocked';
  assistantGateAction: 'remember' | 'redacted' | 'blocked';
}

export interface SearchEpisodicInput {
  ownerId: string;
  scope?: string;
  scopes?: string[];
  query: string;
  limit?: number;
}

export interface RetentionResult {
  episodicDeleted: number;
  ftsDeleted: number;
  embeddingsDeleted: number;
  debriefDeleted: number;
  byScope: Record<string, number>;
}

export interface ProposeSemanticInput {
  ownerId: string;
  scope: string;
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
  evidenceIds?: string[];
  source?: 'heuristic' | 'local-model-hook' | 'debrief' | 'manual-propose';
}

export interface ExtractionResult {
  candidates: SemanticFact[];
  debriefEnqueued: number;
  extractorId: string;
  episodicScanned: number;
}

export interface DecideResult {
  results: Array<{ id: string; ok: boolean; status?: string; error?: string; supersededIds?: string[] }>;
}

export interface EnqueueDebriefInput {
  ownerId: string;
  scope: string;
  kind: DebriefKind;
  question: string;
  evidenceIds?: string[];
  proposedGuess?: string;
  semantic?: { subject: string; predicate: string; object: string; confidence?: number };
  scheduledFor?: string;
  dedupeKey?: string;
}

export interface ForgetResult {
  counts: {
    episodic: number;
    semantic: number;
    procedural: number;
    debrief: number;
    fts: number;
    embeddings: number;
    legacyMemoryItems: number;
  };
  /** Recount after deletion with the same selector: proof, not trust. */
  verifiedRemaining: number;
  selector: { id?: string; scope?: string; queryHash?: string };
}

export interface ExportResult {
  ownerId: string;
  scope: string;
  exportedAt: string;
  truncated: boolean;
  episodic: EpisodicRecord[];
  semantic: SemanticFact[];
  procedural: ProceduralRule[];
  debrief: DebriefItem[];
}

// ---------------------------------------------------------------------------
// Builtin SQLite implementation
// ---------------------------------------------------------------------------

export function createSecretaryMemoryCore(
  options: SecretaryMemoryCoreOptions = {}
): SecretaryMemoryCore {
  const db = options.db ?? getDb();
  ensureSecretaryMemorySchema(db);
  const now = () => options.now?.() ?? new Date();
  const audit = (ownerId: string, action: string, resourceId: string, details: Record<string, unknown>) => {
    if (options.audit === false) return;
    if (typeof options.audit === 'function') {
      options.audit({ ownerId, action, resourceId, details });
      return;
    }
    recordAuditEvent({
      actorId: ownerId,
      actorRole: 'secretary',
      action,
      resourceType: 'secretary-memory',
      resourceId,
      details,
    });
  };
  const gate = (text: string) => gateTextForMemory(text, options.guardConfig);

  function gateMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
    if (!metadata || typeof metadata !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata).slice(0, 32)) {
      if (typeof value === 'string') {
        const gated = gate(value.slice(0, 2000));
        if (gated.action !== 'blocked') out[key] = gated.text;
      } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
        out[key] = value;
      }
      // Nested objects are dropped: metadata is provenance, not a blob store.
    }
    return out;
  }

  function episodicFromRow(row: any): EpisodicRecord {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = row.metadata_json ? JSON.parse(row.metadata_json) : {};
    } catch { /* stored metadata is ours; tolerate corruption as empty */ }
    return {
      id: row.id,
      ownerId: row.owner_id,
      scope: row.scope,
      manifestId: row.manifest_id ?? null,
      source: row.source,
      sensitivity: row.sensitivity,
      text: row.text,
      metadata,
      capturedAt: row.captured_at,
    };
  }

  function semanticFromRow(row: any, at: Date): SemanticFact {
    const ageDays = Math.max(0, (at.getTime() - Date.parse(row.last_seen)) / 86_400_000);
    const effective = Number(
      ((row.confidence ?? 0.5) * Math.pow(0.5, (Number.isFinite(ageDays) ? ageDays : 0) / DECAY_HALF_LIFE_DAYS)).toFixed(4)
    );
    return {
      id: row.id,
      ownerId: row.owner_id,
      scope: row.scope,
      subject: row.subject,
      predicate: row.predicate,
      object: row.object,
      confidence: row.confidence,
      effectiveConfidence: effective,
      decayed: effective < DECAYED_BELOW,
      evidenceIds: parseJsonArray(row.evidence_ids_json),
      sensitiveCategory: row.sensitive_category ?? null,
      requiresTap: true,
      status: row.status,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      validityFrom: row.validity_from ?? null,
      validityTo: row.validity_to ?? null,
    };
  }

  function proceduralFromRow(row: any): ProceduralRule {
    return {
      id: row.id,
      ownerId: row.owner_id,
      scope: row.scope,
      ruleKey: row.rule_key,
      ruleText: row.rule_text,
      version: row.version,
      status: row.status,
      evidenceIds: parseJsonArray(row.evidence_ids_json),
      conflictWith: row.conflict_with ?? null,
      createdAt: row.created_at,
    };
  }

  function debriefFromRow(row: any): DebriefItem {
    let semantic: DebriefItem['semantic'] = null;
    try {
      semantic = row.semantic_json ? JSON.parse(row.semantic_json) : null;
    } catch { semantic = null; }
    return {
      id: row.id,
      ownerId: row.owner_id,
      scope: row.scope,
      kind: row.kind,
      evidenceIds: parseJsonArray(row.evidence_ids_json),
      question: row.question,
      proposedGuess: row.proposed_guess ?? null,
      semantic,
      status: row.status,
      scheduledFor: row.scheduled_for ?? null,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? null,
      resolution: row.resolution ?? null,
    };
  }

  function insertEpisodic(input: {
    ownerId: string;
    scope: string;
    manifestId?: string | null;
    source: string;
    gatedText: string;
    metadata?: Record<string, unknown>;
    capturedAt?: string;
    legacyId?: string | number;
  }): EpisodicRecord {
    const at = now();
    const record: EpisodicRecord = {
      id: newId('epi', at),
      ownerId: input.ownerId,
      scope: input.scope,
      manifestId: input.manifestId ?? null,
      source: String(input.source || 'secretary').slice(0, 80),
      sensitivity: sensitivityForScope(input.scope),
      text: input.gatedText.slice(0, MAX_EPISODIC_CHARS),
      metadata: gateMetadata(input.metadata),
      capturedAt: input.capturedAt ?? at.toISOString(),
    };
    db.prepare(
      `INSERT INTO secretary_episodic
         (id, owner_id, scope, manifest_id, source, sensitivity, text, metadata_json, captured_at, legacy_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id, record.ownerId, record.scope, record.manifestId, record.source,
      record.sensitivity, record.text, JSON.stringify(record.metadata), record.capturedAt,
      input.legacyId !== undefined && input.legacyId !== null ? String(input.legacyId) : null
    );
    if (secretaryMemoryFtsAvailable(db)) {
      db.prepare(
        'INSERT INTO secretary_episodic_fts (episodic_id, owner_id, scope, text) VALUES (?, ?, ?, ?)'
      ).run(record.id, record.ownerId, record.scope, record.text);
    }
    return record;
  }

  function deleteEpisodicIds(ids: string[]): { episodic: number; fts: number; embeddings: number } {
    let episodic = 0;
    let fts = 0;
    let embeddings = 0;
    for (const id of ids) {
      if (secretaryMemoryFtsAvailable(db)) {
        fts += Number(db.prepare('DELETE FROM secretary_episodic_fts WHERE episodic_id = ?').run(id)?.changes ?? 0);
      }
      embeddings += Number(
        db.prepare('DELETE FROM secretary_memory_embeddings WHERE episodic_id = ?').run(id)?.changes ?? 0
      );
      episodic += Number(db.prepare('DELETE FROM secretary_episodic WHERE id = ?').run(id)?.changes ?? 0);
    }
    return { episodic, fts, embeddings };
  }

  const core: SecretaryMemoryCore = {
    fts5Available: () => secretaryMemoryFtsAvailable(db),

    captureEpisodic(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const raw = String(input.text ?? '');
      if (!raw.trim()) throw new MemoryCoreError('invalid_input', 'Episodic capture requires text.');
      const gated = gate(raw);
      if (gated.action === 'blocked') {
        audit(ownerId, 'secretary.memory.capture_blocked', scope, { scope, source: input.source, rules: gated.rules });
        return { stored: false, gateAction: 'blocked', rules: gated.rules };
      }
      const record = insertEpisodic({
        ownerId, scope, manifestId: input.manifestId, source: input.source,
        gatedText: gated.text, metadata: input.metadata, capturedAt: input.capturedAt,
        legacyId: input.legacyId,
      });
      audit(ownerId, 'secretary.memory.captured', record.id, {
        scope, source: record.source, manifestId: record.manifestId, gateAction: gated.action,
      });
      return { stored: true, record, gateAction: gated.action };
    },

    captureTurn(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const gateSide = (text: string) => {
        const gated = gate(String(text ?? ''));
        return gated.action === 'blocked'
          ? { text: '[blocked by memory gate]', action: 'blocked' as const }
          : { text: gated.text, action: gated.action };
      };
      const user = gateSide(input.userText);
      const assistant = gateSide(input.assistantText);
      const record = insertEpisodic({
        ownerId, scope, manifestId: input.manifestId,
        source: input.source ?? 'secretary-turn',
        gatedText: `User: ${user.text}\nAssistant: ${assistant.text}`,
        metadata: { ...input.metadata, userGate: user.action, assistantGate: assistant.action },
      });
      audit(ownerId, 'secretary.memory.captured', record.id, {
        scope, source: record.source, manifestId: record.manifestId,
        userGate: user.action, assistantGate: assistant.action,
      });
      return {
        record,
        gatedUserText: user.text,
        gatedAssistantText: assistant.text,
        userGateAction: user.action,
        assistantGateAction: assistant.action,
      };
    },

    listEpisodic(input) {
      const ownerId = cleanOwner(input.ownerId);
      const limit = Math.max(1, Math.min(500, input.limit ?? 50));
      const rows = input.scope
        ? db.prepare(
            'SELECT * FROM secretary_episodic WHERE owner_id = ? AND scope = ? ORDER BY captured_at DESC LIMIT ?'
          ).all(ownerId, cleanScope(input.scope), limit)
        : db.prepare(
            'SELECT * FROM secretary_episodic WHERE owner_id = ? ORDER BY captured_at DESC LIMIT ?'
          ).all(ownerId, limit);
      return rows.map(episodicFromRow);
    },

    searchEpisodic(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scopes = (input.scopes ?? (input.scope ? [input.scope] : [])).map(cleanScope);
      const limit = Math.max(1, Math.min(200, input.limit ?? 20));
      const tokens = String(input.query ?? '')
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length >= 2 || /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(t))
        .slice(0, 16);
      if (tokens.length === 0) return [];
      const at = now().getTime();
      const recency = (capturedAt: string) => {
        const ageDays = Math.max(0, (at - Date.parse(capturedAt)) / 86_400_000);
        return Number.isFinite(ageDays) ? Math.exp(-ageDays / 90) : 0.5;
      };
      const scopeClause = scopes.length
        ? ` AND e.scope IN (${scopes.map(() => '?').join(',')})`
        : '';
      let scored: Array<EpisodicRecord & { score: number }> = [];
      if (secretaryMemoryFtsAvailable(db)) {
        const match = tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
        try {
          const rows = db.prepare(
            `SELECT e.*, bm25(secretary_episodic_fts) AS bm25
               FROM secretary_episodic_fts f
               JOIN secretary_episodic e ON e.id = f.episodic_id
              WHERE f.owner_id = ? AND secretary_episodic_fts MATCH ?${scopeClause.replaceAll('e.scope', 'f.scope')}
              ORDER BY bm25 ASC LIMIT ?`
          ).all(ownerId, match, ...scopes, limit * 4) as any[];
          scored = rows.map((row) => {
            const record = episodicFromRow(row);
            // bm25: more negative = better. Squash to (0,1), fuse recency.
            const relevance = 1 / (1 + Math.exp(Number(row.bm25 ?? 0)));
            return { ...record, score: Number((0.7 * relevance + 0.3 * recency(record.capturedAt)).toFixed(4)) };
          });
        } catch {
          scored = [];
        }
      }
      if (scored.length === 0) {
        // FTS5 unavailable (or no match): token-overlap fallback over the
        // owner's partition only — never a cross-owner scan.
        const rows = db.prepare(
          `SELECT * FROM secretary_episodic e WHERE e.owner_id = ?${scopeClause}
            ORDER BY captured_at DESC LIMIT 1000`
        ).all(ownerId, ...scopes) as any[];
        scored = rows
          .map((row) => {
            const record = episodicFromRow(row);
            const hay = record.text.toLowerCase();
            const hits = tokens.filter((t) => hay.includes(t)).length;
            return {
              ...record,
              score: hits === 0 ? 0 : Number((0.7 * (hits / tokens.length) + 0.3 * recency(record.capturedAt)).toFixed(4)),
            };
          })
          .filter((r) => r.score > 0);
      }
      return scored.sort((a, b) => b.score - a.score).slice(0, limit);
    },

    async indexEpisodicEmbedding(input) {
      const ownerId = cleanOwner(input.ownerId);
      const row = db.prepare(
        'SELECT * FROM secretary_episodic WHERE id = ? AND owner_id = ?'
      ).get(input.episodicId, ownerId) as any;
      if (!row) throw new MemoryCoreError('not_found', 'Episodic record not found for owner.');
      const [vector] = await input.hook.embed([row.text]);
      const stillThere = db.prepare(
        'SELECT id FROM secretary_episodic WHERE id = ? AND owner_id = ?'
      ).get(input.episodicId, ownerId);
      if (!stillThere) {
        throw new MemoryCoreError('not_found', 'Episodic record was forgotten during indexing.');
      }
      if (!Array.isArray(vector) || vector.length === 0 || vector.some((v) => !Number.isFinite(v))) {
        throw new MemoryCoreError('invalid_input', 'Embedding hook returned an invalid vector.');
      }
      // Single-statement insert guarded by episode existence: a forget
      // landing between the recheck and the insert (another process)
      // cannot leave an orphan vector behind.
      const inserted = db.prepare(
        `INSERT INTO secretary_memory_embeddings
           (episodic_id, owner_id, scope, provider_id, dimension, vector_json)
         SELECT ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM secretary_episodic WHERE id = ? AND owner_id = ?)
         ON CONFLICT(episodic_id, provider_id) DO UPDATE SET
           vector_json = excluded.vector_json, dimension = excluded.dimension`
      ).run(row.id, ownerId, row.scope, input.hook.id, vector.length, JSON.stringify(vector), row.id, ownerId);
      if (Number(inserted?.changes ?? 0) === 0) {
        throw new MemoryCoreError('not_found', 'Episodic record was forgotten during indexing.');
      }
      return { indexed: true, dimension: vector.length };
    },

    async searchEpisodicHybrid(input) {
      const base = core.searchEpisodic({ ...input, limit: Math.max(input.limit ?? 20, 50) });
      const [queryVector] = await input.embeddingHook.embed([input.query]);
      if (!Array.isArray(queryVector) || queryVector.length === 0) return base.slice(0, input.limit ?? 20);
      const cosine = (a: number[], b: number[]) => {
        if (a.length !== b.length) return 0;
        let dot = 0; let na = 0; let nb = 0;
        for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
        return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
      };
      const ownerId = cleanOwner(input.ownerId);
      const scopes = (input.scopes ?? (input.scope ? [input.scope] : [])).map(cleanScope);
      const seenIds = new Set(base.map((r) => r.id));
      const vectorOnly: Array<EpisodicRecord & { score: number }> = [];
      const embRows = db.prepare(
        `SELECT e.*, emb.vector_json FROM secretary_memory_embeddings emb
           JOIN secretary_episodic e ON e.id = emb.episodic_id
          WHERE emb.owner_id = ? AND emb.provider_id = ?
            ${scopes.length ? `AND e.scope IN (${scopes.map(() => '?').join(',')})` : ''}
          LIMIT 100000`
      ).all(ownerId, input.embeddingHook.id, ...scopes) as any[];
      for (const row of embRows) {
        if (seenIds.has(row.id)) continue;
        let sim = 0;
        try { sim = Math.max(0, cosine(queryVector, JSON.parse(row.vector_json))); } catch { sim = 0; }
        if (sim > 0.3) vectorOnly.push({ ...episodicFromRow(row), score: Number((0.4 * sim).toFixed(4)) });
      }
      const fused = [...base.map((record) => {
        const row = db.prepare(
          'SELECT vector_json FROM secretary_memory_embeddings WHERE episodic_id = ? AND owner_id = ? AND provider_id = ?'
        ).get(record.id, record.ownerId, input.embeddingHook.id) as any;
        let sim = 0;
        if (row?.vector_json) {
          try { sim = Math.max(0, cosine(queryVector, JSON.parse(row.vector_json))); } catch { sim = 0; }
        }
        return { ...record, score: Number((0.6 * record.score + 0.4 * sim).toFixed(4)) };
      }), ...vectorOnly];
      return fused.sort((a, b) => b.score - a.score).slice(0, input.limit ?? 20);
    },

    runRetention(input = {}) {
      const at = input.now ?? now();
      const retention = { ...DEFAULT_RETENTION_DAYS_BY_SCOPE, ...(input.retentionDaysByScope ?? {}) };
      const byScope: Record<string, number> = {};
      let episodicDeleted = 0;
      let ftsDeleted = 0;
      let embeddingsDeleted = 0;
      const onlyScopes = input.scopes?.map(cleanScope);
      for (const [scope, days] of Object.entries(retention)) {
        if (onlyScopes && !onlyScopes.includes(scope)) continue;
        if (!Number.isFinite(days) || days <= 0) continue;
        const cutoff = new Date(at.getTime() - days * 86_400_000).toISOString();
        const rows = (input.ownerId
          ? db.prepare(
              'SELECT id FROM secretary_episodic WHERE owner_id = ? AND scope = ? AND captured_at < ?'
            ).all(cleanOwner(input.ownerId), scope, cutoff)
          : db.prepare(
              'SELECT id FROM secretary_episodic WHERE scope = ? AND captured_at < ?'
            ).all(scope, cutoff)) as Array<{ id: string }>;
        if (rows.length === 0) continue;
        const deleted = deleteEpisodicIds(rows.map((r) => r.id));
        episodicDeleted += deleted.episodic;
        ftsDeleted += deleted.fts;
        embeddingsDeleted += deleted.embeddings;
        byScope[scope] = deleted.episodic;
      }
      // Resolved/dismissed debrief items age out with their scope window.
      let debriefDeleted = 0;
      for (const [scope, days] of Object.entries(retention)) {
        if (onlyScopes && !onlyScopes.includes(scope)) continue;
        if (!Number.isFinite(days) || days <= 0) continue;
        const cutoff = new Date(at.getTime() - days * 86_400_000).toISOString();
        const info = input.ownerId
          ? db.prepare(
              `DELETE FROM secretary_debrief WHERE owner_id = ? AND scope = ?
                 AND status IN ('resolved','dismissed') AND created_at < ?`
            ).run(cleanOwner(input.ownerId), scope, cutoff)
          : db.prepare(
              `DELETE FROM secretary_debrief WHERE scope = ?
                 AND status IN ('resolved','dismissed') AND created_at < ?`
            ).run(scope, cutoff);
        debriefDeleted += Number(info?.changes ?? 0);
      }
      const result: RetentionResult = { episodicDeleted, ftsDeleted, embeddingsDeleted, debriefDeleted, byScope };
      audit(input.ownerId ?? 'system', 'secretary.memory.retention', 'retention', { ...result });
      return result;
    },

    proposeSemanticCandidate(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const gatedSubject = gate(String(input.subject ?? '').trim().slice(0, 200));
      const gatedPredicate = gate(String(input.predicate ?? '').trim().slice(0, 120));
      const gatedObject = gate(String(input.object ?? '').trim().slice(0, 1000));
      if (
        gatedSubject.action === 'blocked' || gatedPredicate.action === 'blocked' ||
        gatedObject.action === 'blocked' || !gatedSubject.text || !gatedPredicate.text || !gatedObject.text
      ) {
        throw new MemoryCoreError('gate_blocked', 'Semantic candidate blocked by the memory gate or empty.');
      }
      const subject = gatedSubject.text;
      const predicate = gatedPredicate.text;
      const object = gatedObject.text;
      const confidence = Math.min(1, Math.max(0, input.confidence ?? 0.6));
      const at = now();
      const evidenceIds = [...new Set(input.evidenceIds ?? [])].slice(0, 64);
      const existing = db.prepare(
        `SELECT * FROM secretary_semantic
          WHERE owner_id = ? AND scope = ? AND lower(subject) = lower(?)
            AND lower(predicate) = lower(?) AND status IN ('candidate','confirmed')`
      ).all(ownerId, scope, subject, predicate) as any[];
      const same = existing.find((r) => String(r.object).trim().toLowerCase() === object.trim().toLowerCase());
      const contradictions = existing
        .filter((r) => String(r.object).trim().toLowerCase() !== object.trim().toLowerCase())
        .map((r) => r.id as string);
      let factRow: any;
      let created = false;
      if (same) {
        const priorEvidence = parseJsonArray(same.evidence_ids_json);
        const mergedEvidence = [...new Set([...priorEvidence, ...evidenceIds])];
        const hasNewEvidence = mergedEvidence.length > priorEvidence.length;
        if (hasNewEvidence) {
          db.prepare(
            'UPDATE secretary_semantic SET last_seen = ?, evidence_ids_json = ?, confidence = ? WHERE id = ?'
          ).run(
            at.toISOString(), JSON.stringify(mergedEvidence),
            Math.min(1, Math.max(same.confidence, confidence) + 0.02), same.id
          );
        }
        factRow = db.prepare('SELECT * FROM secretary_semantic WHERE id = ?').get(same.id);
      } else {
        created = true;
        const id = newId('sem', at);
        db.prepare(
          `INSERT INTO secretary_semantic
             (id, owner_id, scope, subject, predicate, object, confidence,
              evidence_ids_json, sensitive_category, status, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?)`
        ).run(
          id, ownerId, scope, subject, predicate, object, confidence,
          JSON.stringify(evidenceIds),
          classifySensitiveCategory({ scope, subject, predicate, object }),
          at.toISOString(), at.toISOString()
        );
        factRow = db.prepare('SELECT * FROM secretary_semantic WHERE id = ?').get(id);
      }
      const fact = semanticFromRow(factRow, at);
      if (contradictions.length > 0 && fact.status === 'candidate') {
        core.enqueueDebrief({
          ownerId, scope, kind: 'contradiction',
          question: `Conflicting facts for ${subject} ${predicate}: keep "${object}" or the existing value?`,
          evidenceIds: [fact.id, ...contradictions],
          proposedGuess: object,
          semantic: { subject, predicate, object, confidence },
          dedupeKey: `contradiction:${scope}:${subject.toLowerCase()}:${predicate.toLowerCase()}:${object.toLowerCase()}`,
        });
      } else if (confidence < LOW_CONFIDENCE_BELOW && fact.status === 'candidate') {
        core.enqueueDebrief({
          ownerId, scope, kind: 'low-confidence',
          question: `Low-confidence guess: ${subject} ${predicate} ${object}. Is that right?`,
          evidenceIds: [fact.id, ...evidenceIds],
          proposedGuess: object,
          semantic: { subject, predicate, object, confidence },
          dedupeKey: `lowconf:${fact.id}`,
        });
      }
      audit(ownerId, 'secretary.memory.semantic_proposed', fact.id, {
        scope, created, contradictions: contradictions.length,
        source: input.source ?? 'manual-propose', sensitiveCategory: fact.sensitiveCategory,
      });
      return { fact, created, contradictions };
    },

    async extractSemanticCandidates(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const episodic = core.listEpisodic({ ownerId, scope, limit: input.limit ?? 100 });
      const proposals: Array<ProposeSemanticInput & { source: 'heuristic' | 'local-model-hook' }> = [];
      for (const record of episodic) {
        for (const found of extractHeuristicFacts(record.text)) {
          proposals.push({ ownerId, scope, ...found, evidenceIds: [record.id], source: 'heuristic' });
        }
      }
      let extractorId = 'heuristic';
      if (input.extractor) {
        extractorId = `heuristic+${input.extractor.id}`;
        const fromHook = await input.extractor.extract({ ownerId, scope, episodic });
        for (const found of fromHook.slice(0, 100)) {
          proposals.push({ ownerId, scope, ...found, source: 'local-model-hook' });
        }
      }
      const countOpenDebrief = () =>
        Number(
          (db.prepare(
            "SELECT COUNT(*) AS n FROM secretary_debrief WHERE owner_id = ? AND scope = ? AND status = 'open'"
          ).get(ownerId, scope) as any)?.n ?? 0
        );
      const before = countOpenDebrief();
      const candidates: SemanticFact[] = [];
      const seen = new Set<string>();
      for (const proposal of proposals) {
        try {
          const { fact } = core.proposeSemanticCandidate(proposal);
          if (!seen.has(fact.id)) {
            seen.add(fact.id);
            candidates.push(fact);
          }
        } catch (err) {
          if (!(err instanceof MemoryCoreError)) throw err;
          // Gate-blocked extraction output is dropped, never stored.
        }
      }
      const after = countOpenDebrief();
      return {
        candidates,
        debriefEnqueued: Math.max(0, after - before),
        extractorId,
        episodicScanned: episodic.length,
      };
    },

    listSemantic(input) {
      const ownerId = cleanOwner(input.ownerId);
      const limit = Math.max(1, Math.min(500, input.limit ?? 100));
      const clauses = ['owner_id = ?'];
      const params: any[] = [ownerId];
      if (input.scope) { clauses.push('scope = ?'); params.push(cleanScope(input.scope)); }
      if (input.scopes?.length) {
        clauses.push(`scope IN (${input.scopes.map(() => '?').join(',')})`);
        params.push(...input.scopes.map(cleanScope));
      }
      if (input.status) { clauses.push('status = ?'); params.push(input.status); }
      const rows = db.prepare(
        `SELECT * FROM secretary_semantic WHERE ${clauses.join(' AND ')}
          ORDER BY last_seen DESC LIMIT ?`
      ).all(...params, limit) as any[];
      const at = now();
      const facts = rows.map((r) => semanticFromRow(r, at));
      return input.includeDecayed ? facts : facts.filter((f) => !f.decayed || f.status === 'candidate');
    },

    decideSemanticCandidates(input) {
      const ownerId = cleanOwner(input.ownerId);
      if (input.channel !== 'tap') {
        throw new MemoryCoreError(
          'tap_required',
          'Semantic promotion is tap-only: health/identity/relationship always, every scope in Phase 1b. Silence is never approval.'
        );
      }
      const results: DecideResult['results'] = [];
      for (const decision of input.decisions.slice(0, 100)) {
        const row = db.prepare(
          'SELECT * FROM secretary_semantic WHERE id = ? AND owner_id = ?'
        ).get(decision.id, ownerId) as any;
        if (!row) {
          results.push({ id: decision.id, ok: false, error: 'not_found' });
          continue;
        }
        if (row.status !== 'candidate') {
          results.push({ id: decision.id, ok: false, error: `already_${row.status}` });
          continue;
        }
        const at = now().toISOString();
        const supersededIds: string[] = [];
        if (decision.decision === 'approve') {
          const conflicts = db.prepare(
            `SELECT id FROM secretary_semantic
              WHERE owner_id = ? AND scope = ? AND lower(subject) = lower(?)
                AND lower(predicate) = lower(?) AND status = 'confirmed' AND id != ?`
          ).all(ownerId, row.scope, row.subject, row.predicate, row.id) as Array<{ id: string }>;
          for (const conflict of conflicts) {
            db.prepare(
              `UPDATE secretary_semantic SET status = 'superseded', validity_to = ?
                WHERE id = ? AND owner_id = ?`
            ).run(at, conflict.id, ownerId);
            supersededIds.push(conflict.id);
          }
          db.prepare(
            `UPDATE secretary_semantic SET status = 'confirmed', validity_from = ?,
               validity_to = NULL, last_seen = ?, decided_at = ?, decided_channel = 'tap'
              WHERE id = ? AND owner_id = ?`
          ).run(at, at, at, row.id, ownerId);
        } else {
          db.prepare(
            `UPDATE secretary_semantic SET status = 'rejected', decided_at = ?, decided_channel = 'tap'
              WHERE id = ? AND owner_id = ?`
          ).run(at, row.id, ownerId);
        }
        audit(ownerId, 'secretary.memory.semantic_decided', row.id, {
          scope: row.scope, decision: decision.decision, channel: 'tap', supersededIds,
        });
        results.push({
          id: row.id, ok: true,
          status: decision.decision === 'approve' ? 'confirmed' : 'rejected',
          supersededIds,
        });
      }
      return { results };
    },

    proposeProceduralRule(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const gatedKey = gate(String(input.ruleKey ?? '').trim().toLowerCase().slice(0, 120));
      const ruleKey = gatedKey.action === 'blocked' ? '' : gatedKey.text;
      const gated = gate(String(input.ruleText ?? '').trim().slice(0, 2000));
      if (!ruleKey || gated.action === 'blocked' || !gated.text) {
        throw new MemoryCoreError('gate_blocked', 'Procedural rule blocked by the memory gate or empty.');
      }
      const confirmed = db.prepare(
        `SELECT * FROM secretary_procedural
          WHERE owner_id = ? AND scope = ? AND rule_key = ? AND status = 'confirmed'
          ORDER BY version DESC LIMIT 1`
      ).get(ownerId, scope, ruleKey) as any;
      const conflictWith =
        confirmed && String(confirmed.rule_text).trim().toLowerCase() !== gated.text.trim().toLowerCase()
          ? (confirmed.id as string)
          : null;
      const at = now();
      const id = newId('pro', at);
      db.prepare(
        `INSERT INTO secretary_procedural
           (id, owner_id, scope, rule_key, rule_text, version, status,
            evidence_ids_json, conflict_with, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?)`
      ).run(
        id, ownerId, scope, ruleKey, gated.text,
        Number((db.prepare(
          `SELECT COALESCE(MAX(version), 0) AS v FROM secretary_procedural
            WHERE owner_id = ? AND scope = ? AND rule_key = ?`
        ).get(ownerId, scope, ruleKey) as any)?.v ?? 0) + 1,
        JSON.stringify([...new Set(input.evidenceIds ?? [])].slice(0, 64)),
        conflictWith, at.toISOString()
      );
      const rule = proceduralFromRow(
        db.prepare('SELECT * FROM secretary_procedural WHERE id = ?').get(id)
      );
      if (conflictWith) {
        core.enqueueDebrief({
          ownerId, scope, kind: 'contradiction',
          question: `Rule "${ruleKey}" would change to "${gated.text}". Replace the confirmed rule?`,
          evidenceIds: [rule.id, conflictWith],
          proposedGuess: gated.text,
          dedupeKey: `rule-conflict:${rule.id}`,
        });
      }
      audit(ownerId, 'secretary.memory.procedural_proposed', rule.id, {
        scope, ruleKey, conflictWith,
      });
      return { rule, conflictWith };
    },

    listProcedural(input) {
      const ownerId = cleanOwner(input.ownerId);
      const clauses = ['owner_id = ?'];
      const params: any[] = [ownerId];
      if (input.scope) { clauses.push('scope = ?'); params.push(cleanScope(input.scope)); }
      if (input.scopes?.length) {
        clauses.push(`scope IN (${input.scopes.map(() => '?').join(',')})`);
        params.push(...input.scopes.map(cleanScope));
      }
      if (input.status) { clauses.push('status = ?'); params.push(input.status); }
      const rows = db.prepare(
        `SELECT * FROM secretary_procedural WHERE ${clauses.join(' AND ')}
          ORDER BY created_at DESC LIMIT ?`
      ).all(...params, Math.max(1, Math.min(500, input.limit ?? 100))) as any[];
      return rows.map(proceduralFromRow);
    },

    decideProceduralRules(input) {
      const ownerId = cleanOwner(input.ownerId);
      if (input.channel !== 'tap') {
        throw new MemoryCoreError('tap_required', 'Procedural rules are tap-approved only.');
      }
      const results: DecideResult['results'] = [];
      for (const decision of input.decisions.slice(0, 100)) {
        const row = db.prepare(
          'SELECT * FROM secretary_procedural WHERE id = ? AND owner_id = ?'
        ).get(decision.id, ownerId) as any;
        if (!row) {
          results.push({ id: decision.id, ok: false, error: 'not_found' });
          continue;
        }
        if (row.status !== 'candidate') {
          results.push({ id: decision.id, ok: false, error: `already_${row.status}` });
          continue;
        }
        const at = now().toISOString();
        const supersededIds: string[] = [];
        if (decision.decision === 'approve') {
          const prior = db.prepare(
            `SELECT id FROM secretary_procedural
              WHERE owner_id = ? AND scope = ? AND rule_key = ? AND status = 'confirmed' AND id != ?`
          ).all(ownerId, row.scope, row.rule_key, row.id) as Array<{ id: string }>;
          for (const p of prior) {
            db.prepare(
              "UPDATE secretary_procedural SET status = 'superseded' WHERE id = ? AND owner_id = ?"
            ).run(p.id, ownerId);
            supersededIds.push(p.id);
          }
          db.prepare(
            `UPDATE secretary_procedural SET status = 'confirmed', decided_at = ?, decided_channel = 'tap'
              WHERE id = ? AND owner_id = ?`
          ).run(at, row.id, ownerId);
        } else {
          db.prepare(
            `UPDATE secretary_procedural SET status = 'rejected', decided_at = ?, decided_channel = 'tap'
              WHERE id = ? AND owner_id = ?`
          ).run(at, row.id, ownerId);
        }
        audit(ownerId, 'secretary.memory.procedural_decided', row.id, {
          scope: row.scope, decision: decision.decision, channel: 'tap', supersededIds,
        });
        results.push({
          id: row.id, ok: true,
          status: decision.decision === 'approve' ? 'confirmed' : 'rejected',
          supersededIds,
        });
      }
      return { results };
    },

    enqueueDebrief(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const gatedQuestion = gate(String(input.question ?? '').trim().slice(0, 1000));
      if (gatedQuestion.action === 'blocked' || !gatedQuestion.text) {
        throw new MemoryCoreError('gate_blocked', 'Debrief question blocked by the memory gate.');
      }
      if (input.dedupeKey) {
        const existing = db.prepare(
          `SELECT * FROM secretary_debrief
            WHERE owner_id = ? AND dedupe_key = ? AND status IN ('open','scheduled')
            ORDER BY created_at DESC LIMIT 1`
        ).get(ownerId, input.dedupeKey) as any;
        if (existing) return { item: debriefFromRow(existing), created: false };
      }
      const at = now();
      const id = newId('deb', at);
      const gatedGuess = input.proposedGuess ? gate(input.proposedGuess.slice(0, 1000)) : null;
      db.prepare(
        `INSERT INTO secretary_debrief
           (id, owner_id, scope, kind, evidence_ids_json, question, proposed_guess,
            semantic_json, status, scheduled_for, dedupe_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, ownerId, scope, input.kind,
        JSON.stringify([...new Set(input.evidenceIds ?? [])].slice(0, 64)),
        gatedQuestion.text,
        gatedGuess && gatedGuess.action !== 'blocked' ? gatedGuess.text : null,
        input.semantic
          ? JSON.stringify({
              subject: gate(String(input.semantic.subject ?? '')).text,
              predicate: gate(String(input.semantic.predicate ?? '')).text,
              object: gate(String(input.semantic.object ?? '')).text,
              confidence: input.semantic.confidence,
            })
          : null,
        input.scheduledFor ? 'scheduled' : 'open',
        input.scheduledFor ?? null,
        input.dedupeKey ?? null,
        at.toISOString()
      );
      const item = debriefFromRow(db.prepare('SELECT * FROM secretary_debrief WHERE id = ?').get(id));
      audit(ownerId, 'secretary.debrief.enqueued', item.id, { scope, kind: item.kind });
      return { item, created: true };
    },

    listDebrief(input) {
      const ownerId = cleanOwner(input.ownerId);
      const clauses = ['owner_id = ?'];
      const params: any[] = [ownerId];
      if (input.scope) { clauses.push('scope = ?'); params.push(cleanScope(input.scope)); }
      if (input.scopes?.length) {
        clauses.push(`scope IN (${input.scopes.map(() => '?').join(',')})`);
        params.push(...input.scopes.map(cleanScope));
      }
      if (input.status) { clauses.push('status = ?'); params.push(input.status); }
      const rows = db.prepare(
        `SELECT * FROM secretary_debrief WHERE ${clauses.join(' AND ')}
          ORDER BY COALESCE(scheduled_for, created_at) ASC LIMIT ?`
      ).all(...params, Math.max(1, Math.min(500, input.limit ?? 100))) as any[];
      return rows.map(debriefFromRow);
    },

    scheduleDebrief(input) {
      const ownerId = cleanOwner(input.ownerId);
      const row = db.prepare(
        'SELECT * FROM secretary_debrief WHERE id = ? AND owner_id = ?'
      ).get(input.id, ownerId) as any;
      if (!row) throw new MemoryCoreError('not_found', 'Debrief item not found for owner.');
      if (row.status === 'resolved' || row.status === 'dismissed') {
        throw new MemoryCoreError('invalid_input', `Debrief item is already ${row.status}.`);
      }
      const scheduledFor = input.scheduledFor
        ? new Date(input.scheduledFor).toISOString()
        : new Date(now().getTime() + Math.max(1, input.deferMinutes ?? 60) * 60_000).toISOString();
      db.prepare(
        "UPDATE secretary_debrief SET status = 'scheduled', scheduled_for = ? WHERE id = ? AND owner_id = ?"
      ).run(scheduledFor, input.id, ownerId);
      audit(ownerId, 'secretary.debrief.scheduled', input.id, { scope: row.scope, scheduledFor });
      return debriefFromRow(db.prepare('SELECT * FROM secretary_debrief WHERE id = ?').get(input.id));
    },

    nextDebriefItem(input) {
      const ownerId = cleanOwner(input.ownerId);
      const at = (input.now ?? now()).toISOString();
      const clauses = ["owner_id = ?", "status IN ('open','scheduled')",
        "(scheduled_for IS NULL OR scheduled_for <= ?)"];
      const params: any[] = [ownerId, at];
      if (input.scope) { clauses.push('scope = ?'); params.push(cleanScope(input.scope)); }
      if (input.scopes?.length) {
        clauses.push(`scope IN (${input.scopes.map(() => '?').join(',')})`);
        params.push(...input.scopes.map(cleanScope));
      }
      const row = db.prepare(
        `SELECT * FROM secretary_debrief WHERE ${clauses.join(' AND ')}
          ORDER BY COALESCE(scheduled_for, created_at) ASC LIMIT 1`
      ).get(...params) as any;
      return row ? debriefFromRow(row) : null;
    },

    resolveDebrief(input) {
      const ownerId = cleanOwner(input.ownerId);
      if (input.channel !== 'tap') {
        throw new MemoryCoreError('tap_required', 'Debrief resolution is tap-only.');
      }
      const row = db.prepare(
        'SELECT * FROM secretary_debrief WHERE id = ? AND owner_id = ?'
      ).get(input.id, ownerId) as any;
      if (!row) throw new MemoryCoreError('not_found', 'Debrief item not found for owner.');
      if (row.status === 'resolved' || row.status === 'dismissed') {
        throw new MemoryCoreError('invalid_input', `Debrief item is already ${row.status}.`);
      }
      const item = debriefFromRow(row);
      if (input.approveGuess && !input.dismiss && !item.semantic) {
        // Approving a guess that cannot produce a candidate must not
        // silently resolve the item and save nothing.
        throw new MemoryCoreError(
          'invalid_input',
          'This debrief item has no structured guess to approve; resolve it with a resolution or dismiss it.'
        );
      }
      let candidate: SemanticFact | null = null;
      if (!input.dismiss && item.semantic) {
        const proposed = core.proposeSemanticCandidate({
          ownerId, scope: item.scope,
          subject: item.semantic.subject,
          predicate: item.semantic.predicate,
          object: item.semantic.object,
          confidence: item.semantic.confidence ?? 0.8,
          evidenceIds: item.evidenceIds,
          source: 'debrief',
        });
        candidate = proposed.fact;
        if (input.approveGuess && candidate.status === 'candidate') {
          core.decideSemanticCandidates({
            ownerId, channel: 'tap',
            decisions: [{ id: candidate.id, decision: 'approve' }],
          });
          candidate = core.listSemantic({ ownerId, scope: item.scope, status: 'confirmed', includeDecayed: true })
            .find((f) => f.id === candidate!.id) ?? candidate;
        }
      }
      const at = now().toISOString();
      const gatedResolution = gate(String(input.resolution ?? '').slice(0, 1000));
      db.prepare(
        `UPDATE secretary_debrief SET status = ?, resolved_at = ?, resolution = ?
          WHERE id = ? AND owner_id = ?`
      ).run(
        input.dismiss ? 'dismissed' : 'resolved', at,
        gatedResolution.action === 'blocked' ? '[blocked by memory gate]' : gatedResolution.text,
        input.id, ownerId
      );
      audit(ownerId, 'secretary.debrief.resolved', input.id, {
        scope: item.scope, dismissed: Boolean(input.dismiss),
        candidateId: candidate?.id ?? null, approveGuess: Boolean(input.approveGuess),
      });
      return {
        item: debriefFromRow(db.prepare('SELECT * FROM secretary_debrief WHERE id = ?').get(input.id)),
        candidate,
      };
    },

    shouldSurfaceDebriefs(input) {
      const ownerId = cleanOwner(input.ownerId);
      // Due count in SQL, status+schedule filtered before any limit:
      // 500 older resolved/future items must not hide newer open ones.
      const clauses = ["owner_id = ?", "status IN ('open','scheduled')",
        '(scheduled_for IS NULL OR scheduled_for <= ?)'];
      const params: any[] = [ownerId, now().toISOString()];
      if (input.scope) { clauses.push('scope = ?'); params.push(cleanScope(input.scope)); }
      if (input.scopes?.length) {
        clauses.push(`scope IN (${input.scopes.map(() => '?').join(',')})`);
        params.push(...input.scopes.map(cleanScope));
      }
      const openCount = Number(
        (db.prepare(
          `SELECT COUNT(*) AS n FROM secretary_debrief WHERE ${clauses.join(' AND ')}`
        ).get(...params) as any)?.n ?? 0
      );
      if (input.context === 'mid-task') {
        return { surface: false, openCount, reason: 'never mid-task' };
      }
      const threshold = input.surfaceThreshold ?? DEBRIEF_DEFAULTS.surfaceThreshold;
      if (openCount < threshold) {
        return { surface: false, openCount, reason: 'below surface threshold' };
      }
      if (input.context === 'idle') {
        const idleThreshold = input.idleThresholdMinutes ?? DEBRIEF_DEFAULTS.idleThresholdMinutes;
        if ((input.idleMinutes ?? 0) < idleThreshold) {
          return { surface: false, openCount, reason: 'not idle long enough' };
        }
      }
      return { surface: true, openCount, reason: `${input.context} surface` };
    },

    debriefBriefingFooter(input) {
      const verdict = core.shouldSurfaceDebriefs({
        ownerId: input.ownerId, scope: input.scope, scopes: input.scopes,
        context: 'briefing-footer', surfaceThreshold: input.surfaceThreshold,
      });
      if (!verdict.surface) return null;
      const next = core.nextDebriefItem({ ownerId: input.ownerId, scope: input.scope, scopes: input.scopes });
      return (
        `Debrief backlog: ${verdict.openCount} open question${verdict.openCount === 1 ? '' : 's'}` +
        (next ? ` — next: ${next.question}` : '') +
        ' (idle moment only, never mid-task: schedule a debrief in the secretary console' +
        ' or resolve one at a time there; nothing is assumed.)'
      );
    },

    forget(input) {
      const ownerId = cleanOwner(input.ownerId);
      if (input.channel !== 'tap') {
        throw new MemoryCoreError('tap_required', 'Forget is tap-only: deletion is destructive and verifiable.');
      }
      const id = input.id?.trim() || undefined;
      const scope = input.scope ? cleanScope(input.scope) : undefined;
      const query = input.query?.trim() || undefined;
      if (!id && !scope && !query) {
        throw new MemoryCoreError('invalid_input', 'Forget requires an id, a scope, or a query.');
      }
      if (query && query.length < 3) {
        throw new MemoryCoreError('invalid_input', 'Forget query must be at least 3 characters.');
      }
      const like = query ? `%${likeEscape(query)}%` : null;
      const collect = (table: string, extra: string, params: any[]): string[] => {
        const clauses = ['owner_id = ?'];
        const allParams: any[] = [ownerId];
        if (id) { clauses.push('id = ?'); allParams.push(id); }
        if (scope) { clauses.push('scope = ?'); allParams.push(scope); }
        if (like) { clauses.push(extra); allParams.push(...params); }
        const rows = db.prepare(
          `SELECT id FROM ${table} WHERE ${clauses.join(' AND ')}`
        ).all(...allParams) as Array<{ id: string }>;
        return rows.map((r) => r.id);
      };
      const episodicIds = collect(
        'secretary_episodic',
        "(text LIKE ? ESCAPE '\\' OR COALESCE(metadata_json,'') LIKE ? ESCAPE '\\')",
        like ? [like, like] : []
      );
      const semanticIds = collect(
        'secretary_semantic',
        "(subject LIKE ? ESCAPE '\\' OR predicate LIKE ? ESCAPE '\\' OR object LIKE ? ESCAPE '\\')",
        like ? [like, like, like] : []
      );
      const proceduralIds = collect(
        'secretary_procedural',
        "(rule_key LIKE ? ESCAPE '\\' OR rule_text LIKE ? ESCAPE '\\')",
        like ? [like, like] : []
      );
      const debriefIds = collect(
        'secretary_debrief',
        "(question LIKE ? ESCAPE '\\' OR COALESCE(proposed_guess,'') LIKE ? ESCAPE '\\' OR COALESCE(resolution,'') LIKE ? ESCAPE '\\' OR COALESCE(semantic_json,'') LIKE ? ESCAPE '\\')",
        like ? [like, like, like, like] : []
      );
      const linkedLegacyIds = episodicIds.length
        ? (db.prepare(
            `SELECT DISTINCT legacy_id FROM secretary_episodic
              WHERE owner_id = ? AND legacy_id IS NOT NULL
                AND id IN (${episodicIds.map(() => '?').join(',')})`
          ).all(ownerId, ...episodicIds) as Array<{ legacy_id: string }>).map((r) => r.legacy_id)
        : [];
      const episodicDeleted = deleteEpisodicIds(episodicIds);
      const deleteByIds = (table: string, ids: string[]) => {
        let n = 0;
        for (const rowId of ids) {
          n += Number(
            db.prepare(`DELETE FROM ${table} WHERE id = ? AND owner_id = ?`).run(rowId, ownerId)?.changes ?? 0
          );
        }
        return n;
      };
      // Legacy memory_items partitions for this owner: bare owner,
      // owner::scope:<scope>, owner::persona:*, owner::domain:*.
      // A scoped forget touches only that scope's partitions
      // (scope:<scope> and domain:<scope>); a numeric id under a
      // scope is likewise confined. Unscoped forget covers all.
      const legacyPartitions = scope
        ? [`${ownerId}::scope:${scope}`, `${ownerId}::domain:${scope}`]
        : null;
      const legacyWhere = (withQuery: boolean): { sql: string; params: any[] } => {
        const clauses: string[] = [];
        const params: any[] = [];
        if (legacyPartitions) {
          clauses.push(`user_id IN (${legacyPartitions.map(() => '?').join(',')})`);
          params.push(...legacyPartitions);
        } else {
          clauses.push("(user_id = ? OR user_id LIKE ? ESCAPE '\\')");
          params.push(ownerId, `${likeEscape(ownerId)}::%`);
        }
        if (id && /^\d+$/.test(id)) { clauses.push('id = ?'); params.push(Number(id)); }
        if (withQuery && like) { clauses.push("content LIKE ? ESCAPE '\\'"); params.push(like); }
        return { sql: clauses.join(' AND '), params };
      };
      let legacyMemoryItems = 0;
      const legacyApplies = Boolean(query) || Boolean(scope && !id) || Boolean(id && /^\d+$/.test(id));
      try {
        if (legacyApplies) {
          const where = legacyWhere(Boolean(query));
          legacyMemoryItems = Number(
            db.prepare(`DELETE FROM memory_items WHERE ${where.sql}`).run(...where.params)?.changes ?? 0
          );
          // REST/MCP legacy rows live under the bare owner id even
          // when their episodic copy has a named scope: the linkage
          // identifies exactly which bare rows this forget owns.
          if (linkedLegacyIds.length > 0) {
            legacyMemoryItems += Number(
              db.prepare(
                `DELETE FROM memory_items
                  WHERE (user_id = ? OR user_id LIKE ? ESCAPE '\\')
                    AND id IN (${linkedLegacyIds.map(() => '?').join(',')})`
              ).run(ownerId, `${likeEscape(ownerId)}::%`, ...linkedLegacyIds.map(Number))?.changes ?? 0
            );
          }
          // Episodic copies linked to deleted legacy notes go too when
          // forgetting by numeric id (collect() above keyed on the
          // episodic id, not the legacy id).
          if (id && /^\d+$/.test(id)) {
            const linked = (db.prepare(
              'SELECT id FROM secretary_episodic WHERE owner_id = ? AND legacy_id = ?'
            ).all(ownerId, id) as Array<{ id: string }>).map((r) => r.id);
            const extra = deleteEpisodicIds(linked.filter((x) => !episodicIds.includes(x)));
            episodicDeleted.episodic += extra.episodic;
            episodicDeleted.fts += extra.fts;
            episodicDeleted.embeddings += extra.embeddings;
          }
        }
      } catch { /* legacy table absent in a bare test db: counts stay 0 */ }
      const counts = {
        episodic: episodicDeleted.episodic,
        semantic: deleteByIds('secretary_semantic', semanticIds),
        procedural: deleteByIds('secretary_procedural', proceduralIds),
        debrief: deleteByIds('secretary_debrief', debriefIds),
        fts: episodicDeleted.fts,
        embeddings: episodicDeleted.embeddings,
        legacyMemoryItems,
      };
      // Verification recount with the same selector across every store
      // (exports are generated on demand from these tables, so a zero
      // recount is also the export proof).
      const remaining =
        collect('secretary_episodic',
          "(text LIKE ? ESCAPE '\\' OR COALESCE(metadata_json,'') LIKE ? ESCAPE '\\')",
          like ? [like, like] : []).length +
        collect('secretary_semantic',
          "(subject LIKE ? ESCAPE '\\' OR predicate LIKE ? ESCAPE '\\' OR object LIKE ? ESCAPE '\\')",
          like ? [like, like, like] : []).length +
        collect('secretary_procedural',
          "(rule_key LIKE ? ESCAPE '\\' OR rule_text LIKE ? ESCAPE '\\')",
          like ? [like, like] : []).length +
        collect('secretary_debrief',
          "(question LIKE ? ESCAPE '\\' OR COALESCE(proposed_guess,'') LIKE ? ESCAPE '\\' OR COALESCE(resolution,'') LIKE ? ESCAPE '\\' OR COALESCE(semantic_json,'') LIKE ? ESCAPE '\\')",
          like ? [like, like, like, like] : []).length;
      let legacyRemaining = 0;
      try {
        if (legacyApplies) {
          const where = legacyWhere(Boolean(query));
          legacyRemaining = Number(
            (db.prepare(`SELECT COUNT(*) AS n FROM memory_items WHERE ${where.sql}`)
              .get(...where.params) as any)?.n ?? 0
          );
          if (scope && query && like) {
            // Unlinked bare-owner rows matching the query may be
            // pre-linkage copies of this scope: count them honestly
            // instead of reporting a false zero proof.
            legacyRemaining += Number(
              (db.prepare(
                "SELECT COUNT(*) AS n FROM memory_items WHERE user_id = ? AND content LIKE ? ESCAPE '\\'"
              ).get(ownerId, like) as any)?.n ?? 0
            );
          }
        }
      } catch { legacyRemaining = 0; }
      let ftsRemaining = 0;
      if (query && secretaryMemoryFtsAvailable(db)) {
        const tokens = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);
        if (tokens.length) {
          try {
            const row = db.prepare(
              `SELECT COUNT(*) AS n FROM secretary_episodic_fts
                WHERE owner_id = ?${scope ? ' AND scope = ?' : ''}
                  AND secretary_episodic_fts MATCH ?`
            ).get(
              ...(scope
                ? [ownerId, scope, tokens.map((t) => `"${t}"`).join(' AND ')]
                : [ownerId, tokens.map((t) => `"${t}"`).join(' AND ')])
            ) as any;
            ftsRemaining = Number(row?.n ?? 0);
          } catch { ftsRemaining = 0; }
        }
      }
      const selector = {
        ...(id ? { id } : {}),
        ...(scope ? { scope } : {}),
        ...(query ? { queryHash: crypto.createHash('sha256').update(query).digest('hex') } : {}),
      };
      audit(ownerId, 'secretary.memory.forgotten', id ?? scope ?? 'query', {
        ...counts, verifiedRemaining: remaining + ftsRemaining + legacyRemaining, selector,
      });
      return { counts, verifiedRemaining: remaining + ftsRemaining + legacyRemaining, selector };
    },

    exportScope(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scope = cleanScope(input.scope);
      const CAP = 100_000;
      const episodicRows = db.prepare(
        'SELECT * FROM secretary_episodic WHERE owner_id = ? AND scope = ? ORDER BY captured_at DESC LIMIT ?'
      ).all(ownerId, scope, CAP + 1) as any[];
      const semanticRows = db.prepare(
        'SELECT * FROM secretary_semantic WHERE owner_id = ? AND scope = ? ORDER BY last_seen DESC LIMIT ?'
      ).all(ownerId, scope, CAP + 1) as any[];
      const proceduralRows = db.prepare(
        'SELECT * FROM secretary_procedural WHERE owner_id = ? AND scope = ? ORDER BY created_at DESC LIMIT ?'
      ).all(ownerId, scope, CAP + 1) as any[];
      const debriefRows = db.prepare(
        'SELECT * FROM secretary_debrief WHERE owner_id = ? AND scope = ? ORDER BY created_at ASC LIMIT ?'
      ).all(ownerId, scope, CAP + 1) as any[];
      const truncated =
        episodicRows.length > CAP || semanticRows.length > CAP ||
        proceduralRows.length > CAP || debriefRows.length > CAP;
      const at = now();
      return {
        ownerId,
        scope,
        exportedAt: at.toISOString(),
        truncated,
        episodic: episodicRows.slice(0, CAP).map(episodicFromRow),
        semantic: semanticRows.slice(0, CAP).map((r) => semanticFromRow(r, at)),
        procedural: proceduralRows.slice(0, CAP).map(proceduralFromRow),
        debrief: debriefRows.slice(0, CAP).map(debriefFromRow),
      };
    },

    getSemanticById(input) {
      const row = db.prepare(
        'SELECT * FROM secretary_semantic WHERE id = ? AND owner_id = ?'
      ).get(input.id, cleanOwner(input.ownerId)) as any;
      return row ? semanticFromRow(row, now()) : null;
    },

    getProceduralById(input) {
      const row = db.prepare(
        'SELECT * FROM secretary_procedural WHERE id = ? AND owner_id = ?'
      ).get(input.id, cleanOwner(input.ownerId)) as any;
      return row ? proceduralFromRow(row) : null;
    },

    getDebriefById(input) {
      const row = db.prepare(
        'SELECT * FROM secretary_debrief WHERE id = ? AND owner_id = ?'
      ).get(input.id, cleanOwner(input.ownerId)) as any;
      return row ? debriefFromRow(row) : null;
    },

    deleteEpisodicForLegacyDelete(input) {
      const ownerId = cleanOwner(input.ownerId);
      let ids: string[] = [];
      if (input.legacyId !== undefined && input.legacyId !== null && String(input.legacyId) !== '') {
        // Exact linkage: only the copy of this legacy note, whatever
        // its text or scope — never substring neighbours.
        ids = (db.prepare(
          'SELECT id FROM secretary_episodic WHERE owner_id = ? AND legacy_id = ?'
        ).all(ownerId, String(input.legacyId)) as Array<{ id: string }>).map((r) => r.id);
      } else if (input.clearAll) {
        ids = (db.prepare(
          "SELECT id FROM secretary_episodic WHERE owner_id = ? AND source IN ('rest-memory','mcp-memory-store')"
        ).all(ownerId) as Array<{ id: string }>).map((r) => r.id);
      } else if (input.query && input.query.trim().length >= 3) {
        // Exact-text match, one episode: deleting one legacy note must
        // not erase other notes/scopes that merely contain its text.
        ids = (db.prepare(
          `SELECT id FROM secretary_episodic
            WHERE owner_id = ? AND source IN ('rest-memory','mcp-memory-store')
              AND text = ?
            ORDER BY captured_at ASC LIMIT 1`
        ).all(ownerId, input.query.trim()) as Array<{ id: string }>).map((r) => r.id);
      }
      const deleted = deleteEpisodicIds(ids);
      if (deleted.episodic > 0) {
        audit(ownerId, 'secretary.memory.legacy_delete_parity', 'legacy', { episodic: deleted.episodic });
      }
      return deleted.episodic;
    },

    retrievePackets(input) {
      const ownerId = cleanOwner(input.ownerId);
      const scopes = [...new Set(input.scopes.map(cleanScope))];
      const limit = Math.max(1, Math.min(100, input.limit ?? 24));
      const packets: ContextPacket[] = [];
      const episodic = core.searchEpisodic({ ownerId, scopes, query: input.query, limit });
      for (const record of episodic) {
        packets.push({
          packetId: `pkt_${record.id}`,
          source: 'memory',
          scope: record.scope,
          kind: 'episodic',
          capturedAt: record.capturedAt,
          checkedAt: now().toISOString(),
          confidence: Math.min(1, Math.max(0, record.score)),
          sensitivity: record.sensitivity,
          text: record.text,
          citation: `episodic:${record.id}`,
          partition: record.scope,
        });
      }
      for (const scope of scopes) {
        for (const fact of core.listSemantic({
          ownerId, scope, status: 'confirmed', includeDecayed: input.includeDecayed, limit: 50,
        })) {
          if (fact.decayed && !input.includeDecayed) continue;
          packets.push({
            packetId: `pkt_${fact.id}`,
            source: 'memory',
            scope: fact.scope,
            kind: 'semantic',
            capturedAt: fact.lastSeen,
            checkedAt: now().toISOString(),
            confidence: fact.effectiveConfidence,
            sensitivity: sensitivityForScope(fact.scope),
            text: `${fact.subject} ${fact.predicate} ${fact.object}`,
            citation: `semantic:${fact.id} evidence=${fact.evidenceIds.join(',') || 'none'}`,
            partition: fact.scope,
          });
        }
        for (const rule of core.listProcedural({ ownerId, scope, status: 'confirmed', limit: 50 })) {
          packets.push({
            packetId: `pkt_${rule.id}`,
            source: 'memory',
            scope: rule.scope,
            kind: 'procedural',
            capturedAt: rule.createdAt,
            checkedAt: now().toISOString(),
            confidence: 0.9,
            sensitivity: sensitivityForScope(rule.scope),
            text: rule.ruleText,
            citation: `procedural:${rule.id} v${rule.version}`,
            partition: rule.scope,
          });
        }
      }
      return packets
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, limit);
    },
  };
  return core;
}

/**
 * Deterministic/heuristic candidate extraction (Phase 1b default).
 * Deliberately conservative: patterns a secretary can defend in a
 * debrief, each with a confidence that routes low guesses to the
 * backlog. A local-model hook may add candidates; neither path can
 * confirm — promotion is tap-only.
 */
export function extractHeuristicFacts(
  text: string
): Array<{ subject: string; predicate: string; object: string; confidence: number }> {
  const facts: Array<{ subject: string; predicate: string; object: string; confidence: number }> = [];
  const clean = (s: string) => s.replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim().slice(0, 300);
  const sentences = String(text ?? '')
    .replace(/^(User|Assistant):\s*/gm, '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 40);
  for (const sentence of sentences) {
    let m: RegExpMatchArray | null;
    if ((m = sentence.match(/\bremember that (.+)/i))) {
      facts.push({ subject: 'user', predicate: 'note', object: clean(m[1]), confidence: 0.72 });
    } else if ((m = sentence.match(/\bmy ([a-z][a-z ]{1,28}?) is (.+)/i))) {
      facts.push({ subject: 'user', predicate: clean(m[1]).toLowerCase(), object: clean(m[2]), confidence: 0.68 });
    } else if ((m = sentence.match(/\bI (prefer|like|love|hate|train|work|live|use|drink|eat) (.+)/i))) {
      facts.push({
        subject: 'user',
        predicate: m[1].toLowerCase(),
        object: clean(m[2]),
        confidence: m[1].toLowerCase() === 'prefer' ? 0.7 : 0.58,
      });
    } else if ((m = sentence.match(/\b([A-Z][a-z]+) is my (mother|father|sister|brother|wife|husband|partner|friend|manager)\b/))) {
      facts.push({ subject: m[1], predicate: 'is-my', object: m[2].toLowerCase(), confidence: 0.74 });
    } else if ((m = sentence.match(/\bI(?:'m| am) ([A-Z][a-z]+(?: [A-Z][a-z]+)?)\b/))) {
      facts.push({ subject: 'user', predicate: 'is-named', object: clean(m[1]), confidence: 0.66 });
    }
  }
  return facts.filter((f) => f.object.length >= 2);
}

/** Assembler sources backed by the memory core: one descriptor per
 * granted read partition that names a secretary scope. Ungranted
 * partitions are denied by the assembler before fetch, as in P1a. */
export function memoryCoreAssemblerSources(input: {
  core: SecretaryMemoryCore;
  ownerId: string;
  manifest: ScopeManifest;
  query: string;
  candidatePartitions: string[];
}): AssemblerSource[] {
  return input.candidatePartitions.map((partition) => ({
    source: 'memory',
    partition,
    fetch: async (): Promise<ContextPacket[]> => {
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(partition) || partition.includes(':')) return [];
      return input.core.retrievePackets({
        ownerId: input.ownerId,
        scopes: [partition],
        query: input.query,
        limit: 24,
      });
    },
  }));
}

let defaultCore: SecretaryMemoryCore | null = null;
let defaultCoreDb: SqliteDb | null = null;

/** Process-wide builtin core over getDb() (rebuilt if the db path —
 * and therefore the handle — changes, e.g. XDG-isolated tests). */
export function getSecretaryMemoryCore(
  options: SecretaryMemoryCoreOptions = {}
): SecretaryMemoryCore {
  if (options.db || options.audit !== undefined || options.guardConfig || options.now) {
    return createSecretaryMemoryCore(options);
  }
  const db = getDb();
  if (!defaultCore || defaultCoreDb !== db) {
    defaultCore = createSecretaryMemoryCore({ db });
    defaultCoreDb = db;
  }
  return defaultCore;
}

/** Best-effort episodic capture for production wiring points
 * (approvals, delegation, briefings): capture must never break the
 * action it records, but a failure is loud in the log. */
export function captureEpisodicBestEffort(input: CaptureEpisodicInput): void {
  try {
    getSecretaryMemoryCore().captureEpisodic(input);
  } catch (err) {
    console.error('[Secretary] episodic capture failed:', err);
  }
}
