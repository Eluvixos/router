/**
 * Secretary context assembler (Phase 1a) — the single choke point
 * between context sources and the prompt.
 *
 * Pure module: ZERO `node:*` imports, no I/O of its own. Callers hand
 * it source descriptors with fetch thunks; enforcement happens BEFORE
 * any fetch:
 *   1. Source not in manifest.readableSources  -> never fetched, audited.
 *   2. Partition not in memory.readPartitions  -> never fetched, audited.
 *   3. Packet sensitivity vs modelCeiling: health/private packets force
 *      local-only routing for the whole request; with no local model
 *      available the assembler returns a structured stop-and-ask and
 *      withholds every packet (never strip-and-cloud for health).
 *   4. Retention: episodic packets older than retention.episodicDays
 *      are excluded; live packets past packetCacheMinutes are marked
 *      stale with checked-at shown.
 * Included packet ids and excluded ids+reasons (never excluded text)
 * go to the audit sink so a briefing can answer "what did you not
 * look at?".
 *
 * Tool enforcement mirrors the assembler: `checkToolGrant` validates
 * callableTools + remaining maxCalls + approval class before execution
 * and returns a structured refusal the model cannot talk its way
 * around — the check is not in the prompt.
 */
import type { ModelCeiling, ScopeManifest } from './manifest.js';

export type PacketKind = 'episodic' | 'semantic' | 'procedural' | 'live';
export type PacketSensitivity = 'public' | 'personal' | 'private' | 'health';

export interface ContextPacket {
  packetId: string;
  source: string;
  scope: string;
  kind: PacketKind;
  capturedAt: string;
  checkedAt: string;
  confidence: number;
  sensitivity: PacketSensitivity;
  text: string;
  citation: string;
  /** Memory partition the packet came from, when applicable. */
  partition?: string;
  /** Live packet older than the manifest packet-cache window. */
  stale?: boolean;
}

export interface AssemblerSource {
  source: string;
  partition?: string;
  /** Called ONLY after grant checks pass. Denied sources never fetch. */
  fetch: () => Promise<ContextPacket[]>;
}

export interface ExcludedPacket {
  packetId: string | null;
  source: string;
  reason:
    | 'source_not_granted'
    | 'partition_not_granted'
    | 'retention_expired'
    | 'duplicate'
    | 'budget_exceeded'
    | 'sensitivity_blocked';
}

export interface StopAndAsk {
  action: 'stop-and-ask';
  code: 'local_model_required' | 'scope_not_granted';
  message: string;
  /** Scope the user would need to switch to / grant, when known. */
  suggestedScope?: string;
}

export interface AssembleResult {
  packets: ContextPacket[];
  includedIds: string[];
  excluded: ExcludedPacket[];
  /** Ceiling after packet sensitivity forcing (never more permissive). */
  effectiveModelCeiling: ModelCeiling;
  stopAndAsk?: StopAndAsk;
}

export interface AssemblerAuditEvent {
  manifestId: string;
  scope: string;
  includedIds: string[];
  excluded: ExcludedPacket[];
  effectiveModelCeiling: ModelCeiling;
  stopAndAskCode?: string;
}

const CEILING_RANK: Record<ModelCeiling, number> = {
  'local-only': 0,
  lan: 1,
  'cloud-allowed': 2,
};

function contentHash(text: string): string {
  // FNV-1a; dedupe only, not a security boundary.
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

export async function assembleContext(input: {
  manifest: ScopeManifest;
  sources: AssemblerSource[];
  now?: Date;
  /** Whether a loopback/local model can serve this request. */
  hasLocalModel?: boolean;
  budgetTokens?: number;
  audit?: (event: AssemblerAuditEvent) => void;
}): Promise<AssembleResult> {
  const { manifest } = input;
  const now = input.now ?? new Date();
  const grantedSources = new Set(manifest.readableSources.map((s) => s.source));
  const grantedPartitions = new Set(manifest.memory.readPartitions);
  const excluded: ExcludedPacket[] = [];
  const candidates: ContextPacket[] = [];

  for (const src of input.sources) {
    if (!grantedSources.has(src.source)) {
      excluded.push({ packetId: null, source: src.source, reason: 'source_not_granted' });
      continue;
    }
    if (src.partition && !grantedPartitions.has(src.partition)) {
      excluded.push({ packetId: null, source: src.source, reason: 'partition_not_granted' });
      continue;
    }
    const fetched = await src.fetch();
    for (const packet of fetched) {
      // Defense in depth: a fetcher returning out-of-scope packets
      // (wrong source/partition stamped on the packet) is filtered
      // here even though the descriptor passed.
      if (packet.source !== src.source) {
        excluded.push({ packetId: packet.packetId, source: packet.source, reason: 'source_not_granted' });
        continue;
      }
      if (packet.partition && !grantedPartitions.has(packet.partition)) {
        excluded.push({ packetId: packet.packetId, source: packet.source, reason: 'partition_not_granted' });
        continue;
      }
      candidates.push(packet);
    }
  }

  const retentionCutoff = now.getTime() - manifest.retention.episodicDays * 86_400_000;
  const cacheCutoff = now.getTime() - manifest.retention.packetCacheMinutes * 60_000;
  const seen = new Set<string>();
  const kept: ContextPacket[] = [];
  for (const packet of candidates) {
    const captured = Date.parse(packet.capturedAt);
    if (
      (packet.kind === 'episodic' || packet.kind === 'semantic') &&
      (!Number.isFinite(captured) || captured < retentionCutoff)
    ) {
      // Unknown capture date fails closed: retention cannot be proved,
      // so the packet is excluded rather than treated as newly captured.
      excluded.push({ packetId: packet.packetId, source: packet.source, reason: 'retention_expired' });
      continue;
    }
    const dedupeKey = `${packet.packetId}:${contentHash(packet.text)}`;
    const textKey = `text:${contentHash(packet.text.trim())}`;
    if (seen.has(dedupeKey) || seen.has(textKey)) {
      excluded.push({ packetId: packet.packetId, source: packet.source, reason: 'duplicate' });
      continue;
    }
    seen.add(dedupeKey);
    seen.add(textKey);
    const checked = Date.parse(packet.checkedAt);
    kept.push({
      ...packet,
      stale: packet.kind === 'live' && Number.isFinite(checked) && checked < cacheCutoff,
    });
  }

  // Sensitivity forcing: health/private packets pin the whole request
  // to local-only, whatever the manifest ceiling said.
  const forcesLocal = kept.some(
    (p) => p.sensitivity === 'health' || p.sensitivity === 'private'
  );
  let effectiveModelCeiling: ModelCeiling = manifest.modelCeiling;
  if (forcesLocal && CEILING_RANK[effectiveModelCeiling] > 0) {
    effectiveModelCeiling = 'local-only';
  }

  if (
    (forcesLocal || manifest.modelCeiling === 'local-only') &&
    input.hasLocalModel === false
  ) {
    const stopAndAsk: StopAndAsk = {
      action: 'stop-and-ask',
      code: 'local_model_required',
      message:
        `Scope '${manifest.scope}' requires a local model (modelCeiling=${manifest.modelCeiling}` +
        `${forcesLocal ? ', health/private packets present' : ''}) and none is available. ` +
        'Refusing to send this context to a cloud model; start a local model or switch scope.',
      suggestedScope: manifest.scope,
    };
    const result: AssembleResult = {
      packets: [],
      includedIds: [],
      excluded: [
        ...excluded,
        ...kept.map((p) => ({
          packetId: p.packetId,
          source: p.source,
          reason: 'sensitivity_blocked' as const,
        })),
      ],
      effectiveModelCeiling,
      stopAndAsk,
    };
    input.audit?.({
      manifestId: manifest.id,
      scope: manifest.scope,
      includedIds: [],
      excluded: result.excluded,
      effectiveModelCeiling,
      stopAndAskCode: stopAndAsk.code,
    });
    return result;
  }

  // Rank: confidence x recency decay, budget-capped.
  const ranked = [...kept].sort((a, b) => {
    const score = (p: ContextPacket) => {
      const ageDays = Math.max(0, (now.getTime() - Date.parse(p.capturedAt)) / 86_400_000);
      const decay = Number.isFinite(ageDays) ? Math.exp(-ageDays / 90) : 0.5;
      return (p.confidence || 0.5) * decay;
    };
    return score(b) - score(a);
  });
  const budget = input.budgetTokens ?? 4000;
  const packets: ContextPacket[] = [];
  let used = 0;
  for (const packet of ranked) {
    const cost = Math.max(1, Math.ceil(packet.text.length / 4));
    if (used + cost > budget) {
      // The first packet is not exempt: a zero/tiny budget includes
      // nothing rather than one oversized packet.
      excluded.push({ packetId: packet.packetId, source: packet.source, reason: 'budget_exceeded' });
      continue;
    }
    used += cost;
    packets.push(packet);
  }

  const result: AssembleResult = {
    packets,
    includedIds: packets.map((p) => p.packetId),
    excluded,
    effectiveModelCeiling,
  };
  input.audit?.({
    manifestId: manifest.id,
    scope: manifest.scope,
    includedIds: result.includedIds,
    excluded,
    effectiveModelCeiling,
  });
  return result;
}

/** Render packets as a provenance-tagged system block (citations inline). */
export function formatPacketsForPrompt(packets: ContextPacket[]): string {
  if (packets.length === 0) return '';
  const lines = packets.map((p) => {
    const text = p.text.replace(/<(?=\/?eluvix-(?:context|memory|knowledge)\b)/gi, '&lt;');
    return (
      `[packet ${p.packetId} source=${p.source} scope=${p.scope} kind=${p.kind} ` +
      `sensitivity=${p.sensitivity} captured=${p.capturedAt} checked=${p.checkedAt} ` +
      `confidence=${p.confidence.toFixed(2)}${p.stale ? ' stale=true' : ''} citation=${p.citation}]\n${text}`
    );
  });
  return `<eluvix-context>\n${lines.join('\n\n')}\n</eluvix-context>`;
}

export interface ToolGrantRefusal {
  allowed: false;
  code: 'tool_not_in_manifest' | 'tool_budget_exceeded' | 'approval_required' | 'read_only';
  message: string;
  action: 'switch-scope' | 'tap-approve' | 'voice-approve';
  tool: string;
  scope: string;
}

export type ToolGrantVerdict = { allowed: true } | ToolGrantRefusal;

/**
 * Tools that mutate state, tracked separately from their approval
 * class: several write tools carry approval 'none' (reminders,
 * calendar create) yet must still be blocked under read-only autonomy.
 * Unknown tools are treated as writes (fail closed) by checkToolGrant.
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'calendar_create_event',
  'calendar_sync',
  'reminders_create',
  'reminders_complete',
  'reminders_snooze',
  'delegate_create',
  'approvals_create',
  'approvals_decide_voice',
  'secretary_remember_preference',
]);

export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'report_get',
  'briefing_get',
  'calendar_list',
  'calendar_find_free_slots',
  'reminders_list',
  'delegate_list',
  'approvals_list',
]);

export function isWriteTool(tool: string): boolean {
  return !READ_ONLY_TOOLS.has(tool);
}

/**
 * Manifest tool check: grant + remaining maxCalls (per-tool and total)
 * + approval class + per-task autonomy. `callsSoFar` counts prior
 * executions under this manifest (per tool name).
 */
export function checkToolGrant(
  manifest: ScopeManifest,
  tool: string,
  opts: { callsSoFar?: Record<string, number> } = {}
): ToolGrantVerdict {
  const grant = manifest.callableTools.find((t) => t.tool === tool);
  if (!grant) {
    return {
      allowed: false,
      code: 'tool_not_in_manifest',
      message:
        `Tool '${tool}' is not in the '${manifest.scope}' scope manifest. ` +
        'Ask the user to switch scope; do not attempt a workaround.',
      action: 'switch-scope',
      tool,
      scope: manifest.scope,
    };
  }
  const calls = opts.callsSoFar ?? {};
  const totalCalls = Object.values(calls).reduce((a, b) => a + b, 0);
  if ((calls[tool] ?? 0) >= grant.maxCalls || totalCalls >= manifest.budget.maxToolCalls) {
    return {
      allowed: false,
      code: 'tool_budget_exceeded',
      message: `Tool '${tool}' call budget exhausted under manifest ${manifest.id}.`,
      action: 'switch-scope',
      tool,
      scope: manifest.scope,
    };
  }
  const autonomy = manifest.autonomyPerTask[tool] ?? 'prepare-and-tap';
  if (autonomy === 'read-only' && isWriteTool(tool)) {
    return {
      allowed: false,
      code: 'read_only',
      message: `Tool '${tool}' is read-only under this manifest's autonomy policy.`,
      action: 'tap-approve',
      tool,
      scope: manifest.scope,
    };
  }
  if (grant.approval === 'tap' && autonomy !== 'autonomous') {
    return {
      allowed: false,
      code: 'approval_required',
      message:
        `Tool '${tool}' requires tap approval under the '${manifest.scope}' manifest ` +
        '(autonomy: prepare-and-tap). Queue an approval proposal instead of executing.',
      action: 'tap-approve',
      tool,
      scope: manifest.scope,
    };
  }
  return { allowed: true };
}
