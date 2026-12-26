/**
 * Secretary console backend (Phase 1c): per-owner autonomy defaults,
 * owner-scoped audit reads, and the commitments board aggregation.
 *
 * Locked rules:
 * - Autonomy defaults to `prepare-and-tap` for every task. The owner
 *   may persist per-task overrides (GUI); they are applied at manifest
 *   mint (explicit mint-time autonomy wins per task). Nothing here can
 *   widen a manifest beyond its template — autonomy only decides
 *   whether a granted tap-tool queues an approval or runs directly.
 * - Audit reads are strictly owner-scoped: an event is visible only
 *   when the owner is its actor (manifest/memory/autonomy events) or
 *   its resource is a manifest the owner owns (assembler
 *   included/excluded decisions, whose actor is `secretary`).
 *   Another user's events read as absent, never as forbidden-with-
 *   details.
 * - Commitments aggregate only owner-scoped records handed in by the
 *   caller (reminders / delegations / approvals services already
 *   scope by userId); this module is the pure board builder.
 *
 * Server-only (SQLite + audit chain). Never import from client code.
 */
import { recordAuditEvent } from '../audit.js';
import { getDb, type SqliteDb } from '../db.js';
import type { Reminder } from '../calendar.js';
import type { Delegation } from '../delegation.js';
import type { PendingApproval } from '../approvals.js';
import { SCOPE_TEMPLATES, type AutonomyMode } from './manifest.js';

export const AUTONOMY_DEFAULT_MODE: AutonomyMode = 'prepare-and-tap';
export const AUTONOMY_MODES: AutonomyMode[] = [
  'prepare-and-tap',
  'autonomous',
  'read-only',
];

/**
 * Every task (tool) a manifest template can grant, with the approval
 * class templates assign it. The GUI renders one autonomy control per
 * task; read tools (approval `none`) are listed too so the owner can
 * pin them `read-only` explicitly, though the mode only gates
 * tap/voice tools in `checkToolGrant`.
 */
export interface AutonomyTask {
  task: string;
  approval: 'none' | 'voice' | 'tap';
  scopes: string[];
}

export const AUTONOMY_TASKS: AutonomyTask[] = (() => {
  const byTask = new Map<string, AutonomyTask>();
  for (const template of Object.values(SCOPE_TEMPLATES)) {
    for (const tool of template.tools) {
      const existing = byTask.get(tool.tool);
      if (existing) {
        if (!existing.scopes.includes(template.scope)) {
          existing.scopes.push(template.scope);
        }
        // Keep the strictest approval class any template assigns.
        const rank = { none: 0, voice: 1, tap: 2 } as const;
        if (rank[tool.approval] > rank[existing.approval]) {
          existing.approval = tool.approval;
        }
      } else {
        byTask.set(tool.tool, {
          task: tool.tool,
          approval: tool.approval,
          scopes: [template.scope],
        });
      }
    }
  }
  return [...byTask.values()].sort((a, b) => a.task.localeCompare(b.task));
})();

const KNOWN_TASKS = new Set(AUTONOMY_TASKS.map((t) => t.task));

export class SecretaryConsoleError extends Error {
  readonly code: 'invalid_input' | 'not_found';
  constructor(code: SecretaryConsoleError['code'], message: string) {
    super(message);
    this.name = 'SecretaryConsoleError';
    this.code = code;
  }
}

function cleanOwner(ownerId: string): string {
  const owner = String(ownerId || '').trim();
  if (!owner || /\s/.test(owner) || owner.includes('::')) {
    throw new SecretaryConsoleError(
      'invalid_input',
      'Secretary console operations require a proved owner identity.'
    );
  }
  return owner;
}

/** Validate an autonomy map from an untrusted body. Throws on junk. */
export function validateAutonomyPerTask(
  raw: unknown
): Record<string, AutonomyMode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SecretaryConsoleError(
      'invalid_input',
      'autonomyPerTask must be an object mapping task -> mode.'
    );
  }
  const out: Record<string, AutonomyMode> = {};
  for (const [task, mode] of Object.entries(raw as Record<string, unknown>)) {
    if (!KNOWN_TASKS.has(task)) {
      throw new SecretaryConsoleError(
        'invalid_input',
        `Unknown autonomy task: ${task}. Known: ${[...KNOWN_TASKS].sort().join(', ')}`
      );
    }
    if (mode !== 'prepare-and-tap' && mode !== 'autonomous' && mode !== 'read-only') {
      throw new SecretaryConsoleError(
        'invalid_input',
        `Unknown autonomy mode for ${task}: ${String(mode)}. Modes: ${AUTONOMY_MODES.join(', ')}`
      );
    }
    out[task] = mode;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Autonomy defaults store (owner-scoped, SQLite builtin substrate)
// ---------------------------------------------------------------------------

export const SECRETARY_AUTONOMY_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS secretary_autonomy_defaults (
    owner_id TEXT PRIMARY KEY,
    autonomy_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export interface AutonomyDefaults {
  ownerId: string;
  /** Owner-persisted overrides only (absent task = default mode). */
  overrides: Record<string, AutonomyMode>;
  /** Effective mode per known task (override or prepare-and-tap). */
  effective: Record<string, AutonomyMode>;
  defaultMode: AutonomyMode;
  updatedAt: string | null;
}

function effectiveAutonomy(
  overrides: Record<string, AutonomyMode>
): Record<string, AutonomyMode> {
  const effective: Record<string, AutonomyMode> = {};
  for (const { task } of AUTONOMY_TASKS) {
    effective[task] = overrides[task] ?? AUTONOMY_DEFAULT_MODE;
  }
  return effective;
}

export function getAutonomyDefaults(
  ownerId: string,
  db: SqliteDb = getDb()
): AutonomyDefaults {
  const owner = cleanOwner(ownerId);
  db.exec(SECRETARY_AUTONOMY_TABLE_SQL);
  const row = db
    .prepare(
      'SELECT autonomy_json, updated_at FROM secretary_autonomy_defaults WHERE owner_id = ?'
    )
    .get(owner) as { autonomy_json?: string; updated_at?: string } | undefined;
  let overrides: Record<string, AutonomyMode> = {};
  if (row?.autonomy_json) {
    try {
      overrides = validateAutonomyPerTask(JSON.parse(row.autonomy_json));
    } catch {
      // A corrupt/legacy row must not brick minting: fall back to the
      // locked default for every task (prepare-and-tap).
      overrides = {};
    }
  }
  return {
    ownerId: owner,
    overrides,
    effective: effectiveAutonomy(overrides),
    defaultMode: AUTONOMY_DEFAULT_MODE,
    updatedAt: row?.updated_at ?? null,
  };
}

/**
 * Persist per-task autonomy overrides for the owner. Merge by
 * default (GUI edits one task at a time); `replace: true` swaps the
 * whole override map. Setting a task back to the default mode drops
 * its override so `overrides` only ever names real deviations.
 * Audited as `secretary.autonomy.updated` (actor = owner).
 */
export function setAutonomyDefaults(input: {
  ownerId: string;
  autonomyPerTask: Record<string, AutonomyMode>;
  replace?: boolean;
  db?: SqliteDb;
  audit?: boolean;
  now?: Date;
}): AutonomyDefaults {
  const owner = cleanOwner(input.ownerId);
  const db = input.db ?? getDb();
  const incoming = validateAutonomyPerTask(input.autonomyPerTask);
  const current = input.replace ? {} : getAutonomyDefaults(owner, db).overrides;
  const merged: Record<string, AutonomyMode> = { ...current, ...incoming };
  for (const [task, mode] of Object.entries(merged)) {
    if (mode === AUTONOMY_DEFAULT_MODE) delete merged[task];
  }
  const updatedAt = (input.now ?? new Date()).toISOString();
  db.exec(SECRETARY_AUTONOMY_TABLE_SQL);
  db.prepare(
    `INSERT INTO secretary_autonomy_defaults (owner_id, autonomy_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(owner_id) DO UPDATE SET
       autonomy_json = excluded.autonomy_json,
       updated_at = excluded.updated_at`
  ).run(owner, JSON.stringify(merged), updatedAt);
  if (input.audit !== false) {
    recordAuditEvent({
      actorId: owner,
      actorRole: 'secretary',
      action: 'secretary.autonomy.updated',
      resourceType: 'secretary-autonomy',
      resourceId: owner,
      details: { overrides: merged, replace: input.replace === true },
    });
  }
  return {
    ownerId: owner,
    overrides: merged,
    effective: effectiveAutonomy(merged),
    defaultMode: AUTONOMY_DEFAULT_MODE,
    updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Owner-scoped secretary audit read
// ---------------------------------------------------------------------------

export interface SecretaryAuditEvent {
  seq: number;
  id: string;
  timestamp: string;
  action: string;
  actorId: string;
  resourceType: string;
  resourceId: string | null;
  /** Manifest scope when the event carries one. */
  scope?: string;
  /** Assembler decisions: packet ids included (never excluded text). */
  includedIds?: string[];
  excluded?: Array<{ packetId: string | null; source: string; reason: string }>;
  effectiveModelCeiling?: string;
  details: Record<string, unknown>;
}

/**
 * Secretary audit events visible to `ownerId`, newest first.
 * Visibility predicate (strict multi-user): actor is the owner, OR
 * the resource is a manifest owned by the owner (assembler events).
 * Optional filters: exact `manifestId` (must be owner-visible, else
 * empty), exact `action`, `limit` (default 50, max 200).
 */
export function listSecretaryAuditForOwner(input: {
  ownerId: string;
  limit?: number;
  manifestId?: string;
  action?: string;
  /** Fail-closed scope confinement: only events carrying this scope. */
  scope?: string;
  db?: SqliteDb;
}): SecretaryAuditEvent[] {
  const owner = cleanOwner(input.ownerId);
  const db = input.db ?? getDb();
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50) || 50));
  const clauses = [
    `action LIKE 'secretary.%'`,
    `(actor_id = ? OR resource_id IN (SELECT id FROM secretary_manifests WHERE owner_id = ?))`,
  ];
  const params: unknown[] = [owner, owner];
  if (input.manifestId) {
    clauses.push('resource_id = ?');
    params.push(input.manifestId);
  }
  if (input.action) {
    clauses.push('action = ?');
    params.push(input.action);
  }
  if (input.scope) {
    // Filter in SQL before LIMIT (canonical JSON details): scoped
    // history must not disappear behind 200 newer other-scope rows.
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.scope)) return [];
    clauses.push(`details_json LIKE '%"scope":"' || ? || '"%'`);
    params.push(input.scope);
  }
  const rows = db
    .prepare(
      `SELECT seq, id, timestamp, actor_id, action, resource_type, resource_id, details_json
       FROM audit_events WHERE ${clauses.join(' AND ')}
       ORDER BY seq DESC LIMIT ?`
    )
    .all(...params, limit) as Array<Record<string, any>>;
  const events = rows.map((row) => {
    let details: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.details_json || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        details = parsed as Record<string, unknown>;
      }
    } catch {
      details = {};
    }
    const event: SecretaryAuditEvent = {
      seq: Number(row.seq),
      id: String(row.id),
      timestamp: String(row.timestamp),
      action: String(row.action),
      actorId: String(row.actor_id),
      resourceType: String(row.resource_type),
      resourceId: row.resource_id ?? null,
      details,
    };
    if (typeof details.scope === 'string') event.scope = details.scope;
    if (Array.isArray(details.includedIds)) {
      event.includedIds = details.includedIds.filter(
        (v): v is string => typeof v === 'string'
      );
    }
    if (Array.isArray(details.excluded)) {
      // Historical rows: canonicalJsonStringify stored a null
      // packetId as {} — normalize back to null on read.
      event.excluded = (
        details.excluded as Array<Record<string, unknown>>
      ).map((entry) => ({
        packetId: typeof entry.packetId === 'string' ? entry.packetId : null,
        source: String(entry.source ?? ''),
        reason: String(entry.reason ?? ''),
      }));
    }
    if (typeof details.effectiveModelCeiling === 'string') {
      event.effectiveModelCeiling = details.effectiveModelCeiling;
    }
    return event;
  });
  // Belt-and-braces: exact scope match on the parsed details too.
  return input.scope ? events.filter((e) => e.scope === input.scope) : events;
}

// ---------------------------------------------------------------------------
// Commitments board (reminders / delegations / approvals due items)
// ---------------------------------------------------------------------------

export interface CommitmentItem {
  kind: 'reminder' | 'delegation' | 'approval';
  id: string;
  title: string;
  status: string;
  /** Reminder dueAt / approval expiresAt; delegations have no due date. */
  dueAt: string | null;
  needsUser: boolean;
  overdue: boolean;
  detail?: string;
}

export interface CommitmentsBoard {
  ownerId: string;
  generatedAt: string;
  windowDays: number;
  counts: {
    remindersDue: number;
    delegationsActive: number;
    delegationsNeedingUser: number;
    approvalsPending: number;
    totalNeedsUser: number;
  };
  /** All items, needs-user first, then by due date (undated last). */
  items: CommitmentItem[];
  sections: {
    reminders: CommitmentItem[];
    delegations: CommitmentItem[];
    approvals: CommitmentItem[];
  };
  /** Sections withheld by a presented manifest (source not granted). */
  excludedSections: Array<{ section: string; reason: string }>;
}

/**
 * Pure board builder. Inputs must already be owner-scoped (the
 * reminder/delegation/approval services scope by userId). Reminders:
 * pending and due within `windowDays` (overdue always included;
 * snoozed reminders count from their snooze time). Delegations:
 * non-terminal. Approvals: pending (expired-pending excluded).
 */
export function buildCommitmentsBoard(input: {
  ownerId: string;
  reminders: Reminder[];
  delegations: Delegation[];
  approvals: PendingApproval[];
  excludedSections?: Array<{ section: string; reason: string }>;
  windowDays?: number;
  now?: Date;
}): CommitmentsBoard {
  const owner = cleanOwner(input.ownerId);
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const windowDays = Math.max(0, Math.min(90, input.windowDays ?? 7));
  const horizonMs = nowMs + windowDays * 86_400_000;

  const reminders: CommitmentItem[] = input.reminders
    .filter((r) => r.status === 'pending')
    .map((r) => {
      const effectiveDue = r.snoozedUntil ?? r.dueAt;
      return { r, effectiveDue, dueMs: Date.parse(effectiveDue) };
    })
    .filter(({ dueMs }) => Number.isFinite(dueMs) && dueMs <= horizonMs)
    .sort((a, b) => a.dueMs - b.dueMs)
    .map(({ r, effectiveDue, dueMs }) => ({
      kind: 'reminder' as const,
      id: r.id,
      title: r.title,
      status: r.status,
      dueAt: effectiveDue,
      needsUser: dueMs <= nowMs,
      overdue: dueMs < nowMs,
      ...(r.recurrence ? { detail: `recurring: ${r.recurrence}` } : {}),
    }));

  const delegations: CommitmentItem[] = input.delegations
    .filter((d) => d.status !== 'done' && d.status !== 'failed')
    .map((d) => ({
      kind: 'delegation' as const,
      id: d.id,
      title: d.title,
      status: d.status,
      dueAt: null,
      needsUser: d.needsUser === true,
      overdue: false,
      ...(d.repo ? { detail: d.repo } : {}),
    }));

  const approvals: CommitmentItem[] = input.approvals
    .filter((a) => a.status === 'pending' && Date.parse(a.expiresAt) > nowMs)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
    .map((a) => ({
      kind: 'approval' as const,
      id: a.id,
      title: a.title,
      status: a.status,
      dueAt: a.expiresAt,
      needsUser: true,
      overdue: false,
      detail: a.kind,
    }));

  const items = [...reminders, ...delegations, ...approvals].sort((a, b) => {
    if (a.needsUser !== b.needsUser) return a.needsUser ? -1 : 1;
    const aDue = a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY;
    const bDue = b.dueAt ? Date.parse(b.dueAt) : Number.POSITIVE_INFINITY;
    return aDue - bDue;
  });

  return {
    ownerId: owner,
    generatedAt: now.toISOString(),
    windowDays,
    counts: {
      remindersDue: reminders.filter((r) => r.needsUser).length,
      delegationsActive: delegations.length,
      delegationsNeedingUser: delegations.filter((d) => d.needsUser).length,
      approvalsPending: approvals.length,
      totalNeedsUser: items.filter((i) => i.needsUser).length,
    },
    items,
    sections: { reminders, delegations, approvals },
    excludedSections: input.excludedSections ?? [],
  };
}
