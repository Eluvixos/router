/**
 * Pure presentation helpers for the Secretary console (Phase 1c UI).
 * Kept free of React/fetch so the batching, grouping, and proof
 * formatting rules are unit-testable without a browser. Shapes mirror
 * the route handlers under /api/v1/secretary/* exactly.
 */

export interface EpisodicItem {
  id: string;
  scope: string;
  source: string;
  sensitivity: string;
  text: string;
  manifestId: string | null;
  capturedAt: string;
}

export interface SemanticItem {
  id: string;
  scope: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  effectiveConfidence: number;
  decayed: boolean;
  evidenceIds: string[];
  sensitiveCategory: string | null;
  status: string;
  firstSeen: string;
  lastSeen: string;
}

export interface ProceduralItem {
  id: string;
  scope: string;
  ruleKey: string;
  ruleText: string;
  version: number;
  status: string;
  evidenceIds: string[];
  conflictWith: string | null;
  createdAt: string;
}

export interface DebriefItemView {
  id: string;
  scope: string;
  kind: string;
  question: string;
  proposedGuess: string | null;
  semantic: { subject: string; predicate: string; object: string } | null;
  status: string;
  scheduledFor: string | null;
  createdAt: string;
  evidenceIds: string[];
}

export interface AuditEventView {
  seq: number;
  id: string;
  timestamp: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  scope?: string;
  includedIds?: string[];
  excluded?: Array<{ packetId: string | null; source: string; reason: string }>;
  effectiveModelCeiling?: string;
  details: Record<string, unknown>;
}

export type AutonomyMode = 'prepare-and-tap' | 'autonomous' | 'read-only';

export interface AutonomyTaskView {
  task: string;
  approval: 'none' | 'voice' | 'tap';
  scopes: string[];
  mode: AutonomyMode;
  source: 'owner' | 'default';
}

export const SECRETARY_SCOPES = [
  'projects',
  'personal',
  'briefing',
  'health',
  'family',
  'side-conversation',
] as const;

export const AUTONOMY_MODES: AutonomyMode[] = [
  'prepare-and-tap',
  'autonomous',
  'read-only',
];

/** Group episodic records into a newest-first day timeline. */
export function groupEpisodicByDay(
  items: EpisodicItem[]
): Array<{ day: string; items: EpisodicItem[] }> {
  const sorted = [...items].sort((a, b) =>
    b.capturedAt.localeCompare(a.capturedAt)
  );
  const groups = new Map<string, EpisodicItem[]>();
  for (const item of sorted) {
    const day = item.capturedAt.slice(0, 10) || 'unknown';
    const list = groups.get(day) ?? [];
    list.push(item);
    groups.set(day, list);
  }
  return [...groups.entries()].map(([day, dayItems]) => ({
    day,
    items: dayItems,
  }));
}

/** "87% (decayed from 92%)" — provenance the owner taps on. */
export function formatConfidence(fact: SemanticItem): string {
  const eff = Math.round(fact.effectiveConfidence * 100);
  if (fact.decayed && Math.abs(fact.confidence - fact.effectiveConfidence) > 0.005) {
    return `${eff}% (decayed from ${Math.round(fact.confidence * 100)}%)`;
  }
  return `${eff}%`;
}

export type PromotionDecision = 'approve' | 'reject';

/**
 * Build the batched decide payload from checkbox state. Only ids the
 * owner explicitly marked are included — silence is never approval,
 * so unmarked candidates stay candidates.
 */
export function promotionBatch(
  marks: Record<string, PromotionDecision | undefined>
): Array<{ id: string; decision: PromotionDecision }> {
  return Object.entries(marks)
    .filter((entry): entry is [string, PromotionDecision] => Boolean(entry[1]))
    .map(([id, decision]) => ({ id, decision }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Diff edited autonomy modes against the server's effective modes.
 * Only changed tasks are PUT; setting a task back to the default
 * `prepare-and-tap` is sent explicitly so the server clears the
 * override.
 */
export function autonomyDiff(
  tasks: AutonomyTaskView[],
  edited: Record<string, AutonomyMode>
): Record<string, AutonomyMode> {
  const out: Record<string, AutonomyMode> = {};
  for (const task of tasks) {
    const next = edited[task.task];
    if (next && next !== task.mode) out[task.task] = next;
  }
  return out;
}

/** One-line audit summary: included/excluded packet counts + ceiling. */
export function auditSummary(event: AuditEventView): string {
  const parts: string[] = [];
  if (event.scope) parts.push(`scope ${event.scope}`);
  if (event.includedIds) parts.push(`${event.includedIds.length} included`);
  if (event.excluded) {
    const reasons = [...new Set(event.excluded.map((e) => e.reason))];
    parts.push(
      `${event.excluded.length} excluded${reasons.length ? ` (${reasons.join(', ')})` : ''}`
    );
  }
  if (event.effectiveModelCeiling) {
    parts.push(`ceiling ${event.effectiveModelCeiling}`);
  }
  return parts.join(' · ');
}

export interface ForgetResultView {
  counts: {
    episodic: number;
    semantic: number;
    procedural: number;
    debrief: number;
    fts: number;
    embeddings: number;
    legacyMemoryItems: number;
  };
  verifiedRemaining: number;
  selector: { id?: string; scope?: string; queryHash?: string };
}

/** Verifiable deletion proof lines; verifiedRemaining must read 0. */
export function forgetProofLines(result: ForgetResultView): string[] {
  const c = result.counts;
  const lines = [
    `episodic deleted: ${c.episodic}`,
    `semantic deleted: ${c.semantic}`,
    `procedural deleted: ${c.procedural}`,
    `debrief deleted: ${c.debrief}`,
    `full-text index rows deleted: ${c.fts}`,
    `embeddings deleted: ${c.embeddings}`,
    `legacy memory items deleted: ${c.legacyMemoryItems}`,
    result.verifiedRemaining === 0
      ? 'verified remaining after deletion: 0 (recount proof)'
      : `WARNING: verified remaining after deletion: ${result.verifiedRemaining}`,
  ];
  if (result.selector.queryHash) {
    lines.push(`selector query hash: ${result.selector.queryHash}`);
  }
  return lines;
}

/** Extract assistant text from an OpenAI-shaped chat completion. */
export function chatCompletionText(json: unknown): string {
  const choices = (json as { choices?: unknown })?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const content = (choices[0] as { message?: { content?: unknown } })?.message
    ?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text?: unknown }).text ?? '')
          : ''
      )
      .join('');
  }
  return '';
}

/** Actionable debrief queue: open/due only — future-scheduled
 * (deferred) items must not resurface as the current question. */
export function debriefQueue(items: DebriefItemView[], nowIso: string): DebriefItemView[] {
  return items
    .filter(
      (i) =>
        (i.status === 'open' || i.status === 'scheduled') &&
        (!i.scheduledFor || i.scheduledFor <= nowIso)
    )
    .sort((a, b) => {
      const aDue = a.scheduledFor && a.scheduledFor <= nowIso ? 0 : 1;
      const bDue = b.scheduledFor && b.scheduledFor <= nowIso ? 0 : 1;
      if (aDue !== bDue) return aDue - bDue;
      // Unscheduled (available now) before future-scheduled.
      const aFuture = a.scheduledFor && a.scheduledFor > nowIso ? 1 : 0;
      const bFuture = b.scheduledFor && b.scheduledFor > nowIso ? 1 : 0;
      if (aFuture !== bFuture) return aFuture - bFuture;
      return a.createdAt.localeCompare(b.createdAt);
    });
}
