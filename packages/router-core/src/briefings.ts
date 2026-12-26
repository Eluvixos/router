/**
 * Phase 4: persona tool-allowlist enforcement, designer tool manifest +
 * preference memory, and proactive secretary briefings.
 *
 * Tool allowlists in personas.ts are families ('image', 'github', ...).
 * Enforcement here is fail-closed for any named persona: a tool survives
 * only when its name equals an allowlist entry or is namespaced under one
 * (`image_generate`, `image.generate`, `github.create-issue`, ...).
 * No persona (legacy callers) = pass-through, unchanged.
 *
 * Briefings are composed deterministically from the progress report plus
 * delegated-work / calendar sections. There is no scheduler daemon in
 * this repo (no cron pattern exists), so briefings are pull-based
 * (GET /api/v1/briefing) or pushed by an external scheduler hitting that
 * route / deliverBriefingWebhook. nextBriefingTime only computes when
 * the next configured time falls.
 */

import { personaMemoryPartition, type Persona } from './personas.js';
import { gateTextForMemory } from './guard.js';
import {
  assembleContext,
  type AssemblerSource,
  type ContextPacket,
} from './secretary/assembler.js';
import type { ScopeManifest } from './secretary/manifest.js';
import { captureEpisodicBestEffort, getSecretaryMemoryCore } from './secretary/memory-core.js';
import type { ConnectorFetch, ProgressReport } from './connectors.js';
import { computeWebhookHmacSignature } from './webhooks.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { resolveUpstreamSecret } from './secrets.js';

// ---------------------------------------------------------------------------
// Tool allowlist enforcement
// ---------------------------------------------------------------------------

export class ToolNotAllowedError extends Error {
  readonly code = 'tool_not_allowed' as const;
  readonly personaId: string;
  readonly toolName: string;
  constructor(personaId: string, toolName: string) {
    super(`Tool "${toolName}" is not in the ${personaId} persona tool allowlist.`);
    this.name = 'ToolNotAllowedError';
    this.personaId = personaId;
    this.toolName = toolName;
  }
}

/** Extract a tool name from OpenAI ({function:{name}}), MCP ({name}), or string shapes. */
export function toolNameOf(tool: unknown): string | null {
  if (typeof tool === 'string') return tool.trim() || null;
  if (!tool || typeof tool !== 'object') return null;
  const record = tool as Record<string, unknown>;
  if (typeof record.name === 'string' && record.name.trim()) return record.name.trim();
  const fn = record.function;
  if (fn && typeof fn === 'object') {
    const name = (fn as Record<string, unknown>).name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return null;
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Whether `toolName` is allowed for `persona`. Null/undefined persona
 * (legacy, no persona selected) allows everything — existing callers are
 * unchanged. A named persona allows only its allowlist families; unknown
 * or unparseable tool names are denied.
 */
export function isToolAllowed(
  persona: Persona | null | undefined,
  toolName: string | null | undefined
): boolean {
  if (!persona) return true;
  if (!toolName || !toolName.trim()) return false;
  const name = normalizeToolName(toolName);
  return (persona.toolAllowlist ?? []).some((raw) => {
    const family = normalizeToolName(String(raw));
    if (!family) return false;
    return (
      name === family ||
      name.startsWith(`${family}_`) ||
      name.startsWith(`${family}.`) ||
      name.startsWith(`${family}-`) ||
      name.startsWith(`${family}:`)
    );
  });
}

/**
 * Filter a request's tools down to what the persona may use. Legacy
 * (no persona) returns the input array unchanged (same reference).
 * Persona present: only allowlisted tools survive, order preserved.
 */
export function filterToolsForPersona<T>(
  persona: Persona | null | undefined,
  tools: T[] | null | undefined
): T[] | null | undefined {
  if (!persona) return tools;
  if (!Array.isArray(tools)) return tools;
  return tools.filter((tool) => isToolAllowed(persona, toolNameOf(tool)));
}

/** Throw ToolNotAllowedError unless the persona may use `toolName`. */
export function assertToolAllowed(
  persona: Persona | null | undefined,
  toolName: string
): void {
  if (!persona) return;
  if (!isToolAllowed(persona, toolName)) {
    throw new ToolNotAllowedError(persona.id, toolName);
  }
}

/**
 * Sanitize an OpenAI `tool_choice` against the filtered tool set: a
 * forced choice naming a tool the persona may not use degrades to
 * 'auto' (never silently forwards a denied forced call). Legacy
 * pass-through. String choices ('auto'/'none'/'required') pass through,
 * except 'required' with no surviving tools degrades to 'none'.
 */
export function filterToolChoiceForPersona(
  persona: Persona | null | undefined,
  toolChoice: unknown,
  survivingTools: unknown[] | null | undefined
): unknown {
  if (!persona || toolChoice == null) return toolChoice;
  const surviving = Array.isArray(survivingTools) ? survivingTools : [];
  if (typeof toolChoice === 'string') {
    if (toolChoice === 'required' && surviving.length === 0) return 'none';
    return toolChoice;
  }
  const name = toolNameOf(toolChoice);
  if (name && isToolAllowed(persona, name)) return toolChoice;
  return surviving.length > 0 ? 'auto' : 'none';
}

// ---------------------------------------------------------------------------
// Designer tool manifest (allowlist family -> real repo capability)
// ---------------------------------------------------------------------------

export interface DesignerToolManifestEntry {
  /** Allowlist family from the designer persona. */
  family: string;
  /** Concrete tool names a caller may offer under this family. */
  toolNames: string[];
  /** True only when a real route/capability exists in the repo today. */
  available: boolean;
  /** Where it lives, or why it is a stub. */
  capability: string;
  /** Approval rule that applies before externalising output, if any. */
  approval?: string;
}

/**
 * Honest mapping of the designer allowlist to what exists:
 * - `image`: REAL. POST /api/v1/images/generations (Next.js) and
 *   POST /v1/images/generations (desktop), ComfyUI-backed. Availability
 *   still depends on a configured ComfyUI/media upstream at runtime.
 * - `mockup`: REAL. POST/GET /api/v1/mockups (desktop parity),
 *   validated layout spec rendered to escaped self-contained HTML.
 * VectorCraft/ArtCraft MCP prompt-injection exists in router-core but
 * is NOT in the designer allowlist, so those tools stay denied for the
 * designer until the allowlist is deliberately extended.
 */
export const DESIGNER_TOOL_MANIFEST: DesignerToolManifestEntry[] = [
  {
    family: 'image',
    toolNames: ['image_generate'],
    available: true,
    capability:
      'POST /api/v1/images/generations (desktop: /v1/images/generations), ComfyUI-backed; requires a configured media upstream.',
    approval: 'publish',
  },
  {
    family: 'mockup',
    toolNames: ['mockup_create'],
    available: true,
    capability:
      'POST /api/v1/mockups (desktop: /v1/mockups), validated layout spec -> escaped self-contained HTML; accept/reject records designer preference memory.',
    approval: 'publish',
  },
];

/** Manifest entries for a persona's allowlist families (designer by default). */
export function designerToolManifest(
  persona?: Persona | null
): DesignerToolManifestEntry[] {
  if (!persona) return DESIGNER_TOOL_MANIFEST.map((e) => ({ ...e, toolNames: [...e.toolNames] }));
  const families = new Set((persona.toolAllowlist ?? []).map(normalizeToolName));
  return DESIGNER_TOOL_MANIFEST.filter((e) => families.has(e.family)).map((e) => ({
    ...e,
    toolNames: [...e.toolNames],
  }));
}

// ---------------------------------------------------------------------------
// Designer preference memory (persona:designer partition)
// ---------------------------------------------------------------------------

export interface DesignerPreferenceInput {
  userId: string;
  kind: 'preference' | 'rejection';
  /** What the preference is about, e.g. 'logo direction' / 'palette'. */
  subject: string;
  /** The preference itself, in the user's words where possible. */
  detail: string;
  now?: Date;
}

export interface DesignerPreferenceMemory {
  /** Storage partition: `<user>::persona:designer`. */
  partition: string;
  scope: 'persona:designer';
  /** Turn shape ContextProvider.remember() accepts. */
  turn: { user: { role: 'user'; content: string }; assistant: string };
  /** RequestScope-shaped scope for remember(); userId is the partition. */
  requestScope: { userId: string; origin: 'client'; personaId: 'designer' };
  text: string;
}


/**
 * Forced-strength memory gate for preference writes (Phase 1a hole
 * closure): preference text is long-term memory, so it passes the
 * same gateTextForMemory as MCP store / transcript ingestion.
 * Injection -> blocked (stored:false, reason named); PII -> redacted
 * form stored. Returns null when blocked.
 */
function gatePreferenceTurn<T extends { user: { role: 'user'; content: string }; assistant: string }>(
  turn: T
): { turn: T; blocked: boolean; rules: string[] } {
  const userGate = gateTextForMemory(turn.user.content);
  if (userGate.action === 'blocked') return { turn, blocked: true, rules: userGate.rules };
  const assistantGate = gateTextForMemory(turn.assistant);
  if (assistantGate.action === 'blocked') return { turn, blocked: true, rules: assistantGate.rules };
  return {
    turn: {
      ...turn,
      user: { ...turn.user, content: userGate.text },
      assistant: assistantGate.text,
    },
    blocked: false,
    rules: [...userGate.rules, ...assistantGate.rules],
  };
}

function cleanMemoryText(text: string, maxChars: number): string {
  const cleaned = String(text ?? '')
    .replace(/<\/?eluvix-(?:memory|knowledge)[^>]*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trimEnd() : cleaned;
}

/**
 * Pure builder for a designer preference/rejection memory record.
 * Throws on empty subject/detail (fail closed — never store noise).
 * Wiring: pass `turn` + `requestScope` to the context provider's
 * remember() exactly as the chat write-back path does (see C.md).
 */
export function buildDesignerPreferenceMemory(
  input: DesignerPreferenceInput
): DesignerPreferenceMemory {
  const subject = cleanMemoryText(input.subject, 200);
  const detail = cleanMemoryText(input.detail, 1000);
  if (!subject || !detail) {
    throw new Error('Designer preference memory requires a non-empty subject and detail.');
  }
  const partition = personaMemoryPartition(input.userId, 'designer');
  const verb = input.kind === 'rejection' ? 'Rejected' : 'Prefers';
  const text = `Design ${input.kind} — ${subject}: ${detail}`;
  return {
    partition,
    scope: 'persona:designer',
    turn: {
      user: { role: 'user', content: `${verb} (${subject}): ${detail}` },
      assistant: `Noted. I'll remember this design ${input.kind} for ${subject}.`,
    },
    requestScope: { userId: partition, origin: 'client', personaId: 'designer' },
    text,
  };
}

/**
 * Record a designer preference via an injected remember() (the context
 * provider's, in the integrator's wiring). No provider = explicit
 * {stored:false}, never a silent pretend-write.
 */
export async function recordDesignerPreference(
  input: DesignerPreferenceInput,
  deps: {
    remember?: (
      turn: DesignerPreferenceMemory['turn'],
      scope: DesignerPreferenceMemory['requestScope']
    ) => Promise<void>;
  } = {}
): Promise<{ stored: boolean; partition: string; reason?: string }> {
  const memory = buildDesignerPreferenceMemory(input);
  const gated = gatePreferenceTurn(memory.turn);
  if (gated.blocked) {
    return { stored: false, partition: memory.partition, reason: `memory gate blocked preference (${gated.rules.join(', ')})` };
  }
  if (!deps.remember) {
    return { stored: false, partition: memory.partition, reason: 'no memory provider wired' };
  }
  await deps.remember(gated.turn, memory.requestScope);
  return { stored: true, partition: memory.partition };
}

// ---------------------------------------------------------------------------
// Secretary preference memory (persona:secretary partition)
// ---------------------------------------------------------------------------

export interface SecretaryPreferenceInput {
  userId: string;
  kind: 'preference' | 'rule' | 'schedule';
  /** What the preference/rule is about, e.g. 'morning briefing' / 'quiet hours'. */
  subject: string;
  /** The preference or rule itself, in the user's words where possible. */
  detail: string;
  now?: Date;
}

export interface SecretaryPreferenceMemory {
  /** Storage partition: `<user>::persona:secretary`. */
  partition: string;
  scope: 'persona:secretary';
  /** Turn shape ContextProvider.remember() accepts. */
  turn: { user: { role: 'user'; content: string }; assistant: string };
  /** RequestScope-shaped scope for remember(); userId is the partition. */
  requestScope: { userId: string; origin: 'client'; personaId: 'secretary' };
  text: string;
}

/**
 * Pure builder for a secretary preference/rule/schedule memory record.
 * Throws on empty subject/detail (fail closed — never store noise).
 */
export function buildSecretaryPreferenceMemory(
  input: SecretaryPreferenceInput
): SecretaryPreferenceMemory {
  const subject = cleanMemoryText(input.subject, 200);
  const detail = cleanMemoryText(input.detail, 1000);
  if (!subject || !detail) {
    throw new Error('Secretary preference memory requires a non-empty subject and detail.');
  }
  const partition = personaMemoryPartition(input.userId, 'secretary');
  const label =
    input.kind === 'rule'
      ? 'Rule'
      : input.kind === 'schedule'
        ? 'Schedule preference'
        : 'Preference';
  const text = `Secretary ${input.kind} — ${subject}: ${detail}`;
  return {
    partition,
    scope: 'persona:secretary',
    turn: {
      user: { role: 'user', content: `${label} (${subject}): ${detail}` },
      assistant: `Noted. I'll remember this secretary ${input.kind} for ${subject}.`,
    },
    requestScope: { userId: partition, origin: 'client', personaId: 'secretary' },
    text,
  };
}

/**
 * Record a secretary preference via an injected remember().
 * No provider = explicit { stored: false }, never a silent pretend-write.
 */
export async function recordSecretaryPreference(
  input: SecretaryPreferenceInput,
  deps: {
    remember?: (
      turn: SecretaryPreferenceMemory['turn'],
      scope: SecretaryPreferenceMemory['requestScope']
    ) => Promise<void>;
  } = {}
): Promise<{ stored: boolean; partition: string; reason?: string; proceduralCandidateId?: string }> {
  const memory = buildSecretaryPreferenceMemory(input);
  const gated = gatePreferenceTurn(memory.turn);
  if (gated.blocked) {
    return { stored: false, partition: memory.partition, reason: `memory gate blocked preference (${gated.rules.join(', ')})` };
  }
  // Phase 1b: preferences land episodically and as tap-approved
  // procedural-rule candidates (never silently confirmed rules).
  captureEpisodicBestEffort({
    ownerId: input.userId,
    scope: 'personal',
    source: 'preference',
    text: memory.text,
  });
  let proceduralCandidateId: string | undefined;
  try {
    const proposed = getSecretaryMemoryCore().proposeProceduralRule({
      ownerId: input.userId,
      scope: 'personal',
      ruleKey: input.subject.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80),
      ruleText: gated.turn.user.content,
    });
    proceduralCandidateId = proposed.rule.id;
  } catch (err) {
    console.error('[Secretary] procedural candidate proposal failed:', err);
  }
  if (!deps.remember) {
    return {
      stored: false, partition: memory.partition,
      reason: 'no memory provider wired', proceduralCandidateId,
    };
  }
  await deps.remember(gated.turn, memory.requestScope);
  return { stored: true, partition: memory.partition, proceduralCandidateId };
}

// ---------------------------------------------------------------------------
// Briefings
// ---------------------------------------------------------------------------

export interface BriefingsConfig {
  enabled?: boolean;
  /** Local wall-clock times 'HH:MM' (24h). Interpreted in `timezone`. */
  times?: string[];
  /** IANA timezone for `times`. Default 'UTC'. */
  timezone?: string;
  /** Persona that owns briefings. Default 'secretary'. */
  persona?: string;
  webhookUrl?: string;
  /** Literal secret or SecretRef (`env:BRIEFING_WEBHOOK_SECRET`, ...). */
  webhookSecret?: string;
  /** Enable the internal idempotent webhook scheduler daemon. Default false. */
  schedulerEnabled?: boolean;
  /** Target user id for scheduled briefings. Default 'default'. */
  userId?: string;
}

export interface BriefingSection {
  id: 'progress' | 'delegated-work' | 'calendar' | 'approvals';
  status: 'ok' | 'unavailable';
  headline: string;
  items: string[];
  needsUser?: string[];
}

export interface Briefing {
  /** Scope manifest this briefing was composed under (Phase 1a). */
  manifestId?: string;
  scope?: string;
  /** Assembler packet ids included / sections excluded by the manifest. */
  packetIds?: string[];
  excludedSections?: Array<{ section: string; reason: string }>;
  generatedAt: string;
  persona: string;
  enabled: boolean;
  /** ISO time of the next configured briefing, or null if none/disabled. */
  nextScheduledAt: string | null;
  sections: BriefingSection[];
  spokenSummary: string;
  /** Debrief backlog footer (Phase 1b): idle/briefing surfacing only,
   * never mid-task. Null when below threshold. */
  debriefFooter?: string | null;
  needsUser: string[];
  report?: ProgressReport;
}

function parseBriefingTime(raw: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(raw ?? '').trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** UTC offset (ms) of `timeZone` at instant `date`, via Intl parts. */
function timeZoneOffsetMs(timeZone: string, date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * Next instant strictly after `now` matching one of `times` ('HH:MM')
 * in `timeZone` (default UTC). Invalid entries are ignored; no valid
 * times = null. Pure.
 */
export function nextBriefingTime(
  times: string[] | null | undefined,
  now: Date = new Date(),
  timeZone = 'UTC'
): Date | null {
  const parsed = (times ?? [])
    .map(parseBriefingTime)
    .filter((t): t is { hour: number; minute: number } => t !== null);
  if (parsed.length === 0 || !Number.isFinite(now.getTime())) return null;
  let tz = timeZone || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = 'UTC';
  }
  let best: number | null = null;
  // Check today and tomorrow in the target zone (offset may shift at DST;
  // recomputing per candidate keeps the wall-clock time right).
  for (const dayOffset of [0, 1]) {
    const probe = new Date(now.getTime() + dayOffset * 86_400_000);
    const offset = tz === 'UTC' ? 0 : timeZoneOffsetMs(tz, probe);
    const local = new Date(probe.getTime() + offset);
    for (const { hour, minute } of parsed) {
      const candidateLocal = Date.UTC(
        local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute, 0, 0
      );
      const candidate = candidateLocal - offset;
      if (candidate > now.getTime() && (best === null || candidate < best)) {
        best = candidate;
      }
    }
  }
  return best === null ? null : new Date(best);
}

export interface BriefingDeps {
  config?: BriefingsConfig;
  /**
   * Scope manifest (Phase 1a): section providers whose source is not
   * granted are never called (enforcement before fetch); excluded
   * sections are named in the briefing and audit sink.
   */
  manifest?: ScopeManifest;
  /** Assembler token budget for section packets (default 4000). */
  budgetTokens?: number;
  assemblerAudit?: (event: import('./secretary/assembler.js').AssemblerAuditEvent) => void;
  now?: Date;
  /** Progress report value, or a thunk producing one. */
  progressReport?: ProgressReport | (() => Promise<ProgressReport>);
  /** Slice A delegated-work section provider; absent = honest stub. */
  delegatedWork?: () => Promise<BriefingSection>;
  /** Calendar section provider (calendar.ts); absent = honest stub. */
  calendar?: () => Promise<BriefingSection>;
  /** Pending approvals section provider (approvals.ts); appended only when provided. */
  approvals?: () => Promise<BriefingSection>;
  /** Owner for episodic capture + debrief footer. Default manifest owner / config userId. */
  userId?: string;
  /** Capture the composed briefing episodically (default true; pass
   * false for peek/preview compositions that are not delivered). */
  captureEpisodic?: boolean;
  debriefSurfaceThreshold?: number;
  /**
   * Extra assembler sources (Phase 1c projects provider) assembled
   * alongside the section packets under the manifest: ungranted
   * sources are denied before fetch and audit-logged. Ignored
   * without a manifest.
   */
  extraSources?: AssemblerSource[];
}

const DELEGATED_STUB: BriefingSection = {
  id: 'delegated-work',
  status: 'unavailable',
  headline: 'Delegated work is not wired into briefings yet.',
  items: [],
};
const CALENDAR_STUB: BriefingSection = {
  id: 'calendar',
  status: 'unavailable',
  headline: 'Calendar section is unavailable right now.',
  items: [],
};
const APPROVALS_STUB: BriefingSection = {
  id: 'approvals',
  status: 'unavailable',
  headline: 'Approvals section is unavailable right now.',
  items: [],
};

/**
 * Compose a briefing: progress report + delegated-work + calendar.
 * Provider failures degrade to an unavailable section, never throw.
 */
export async function composeBriefing(deps: BriefingDeps = {}): Promise<Briefing> {
  const now =
    deps.now instanceof Date && Number.isFinite(deps.now.getTime()) ? deps.now : new Date();
  const config = deps.config ?? {};
  const enabled = config.enabled === true;
  const persona = (config.persona ?? 'secretary').trim().toLowerCase() || 'secretary';
  const next = enabled
    ? nextBriefingTime(config.times, now, config.timezone ?? 'UTC')
    : null;

  const manifest = deps.manifest;
  const grantedSources = new Set((manifest?.readableSources ?? []).map((g) => g.source));
  const excludedSections: Array<{ section: string; reason: string }> = [];
  const sectionGranted = (section: string, sources: string[]): boolean => {
    if (!manifest) return true;
    if (sources.some((src) => grantedSources.has(src))) return true;
    excludedSections.push({ section, reason: 'source_not_granted' });
    return false;
  };
  const progressGranted = sectionGranted('progress', [
    'paperclip', 'github', 'openproject', 'fitdjinn', 'boltbooks', 'bokbot', 'ironcladgrants', 'delegation',
  ]);
  let report: ProgressReport | undefined;
  let progressSection: BriefingSection;
  try {
    report = !progressGranted
      ? undefined
      : typeof deps.progressReport === 'function'
        ? await deps.progressReport()
        : deps.progressReport;
  } catch {
    report = undefined;
  }
  if (report) {
    progressSection = {
      id: 'progress',
      status: 'ok',
      headline: report.spokenSummary,
      items: report.sections.map((s) => s.headline),
    };
  } else {
    progressSection = {
      id: 'progress',
      status: 'unavailable',
      headline: 'Progress report is unavailable right now.',
      items: [],
    };
  }

  const safeSection = async (
    provider: (() => Promise<BriefingSection>) | undefined,
    stub: BriefingSection
  ): Promise<BriefingSection> => {
    if (!provider) return { ...stub, items: [] };
    try {
      const section = await provider();
      return { ...section, id: stub.id };
    } catch {
      return { ...stub, items: [] };
    }
  };
  const notInScope = (stub: BriefingSection): BriefingSection => ({
    ...stub,
    items: [],
    headline: `Not in the '${manifest?.scope}' scope manifest; switch scope to include it.`,
  });
  const [delegated, calendar, approvals] = await Promise.all([
    sectionGranted('delegated-work', ['delegation'])
      ? safeSection(deps.delegatedWork, DELEGATED_STUB)
      : Promise.resolve(notInScope(DELEGATED_STUB)),
    sectionGranted('calendar', ['calendar'])
      ? safeSection(deps.calendar, CALENDAR_STUB)
      : Promise.resolve(notInScope(CALENDAR_STUB)),
    deps.approvals
      ? sectionGranted('approvals', ['approvals'])
        ? safeSection(deps.approvals, APPROVALS_STUB)
        : Promise.resolve(notInScope(APPROVALS_STUB))
      : Promise.resolve(null),
  ]);

  let sections: BriefingSection[] = [progressSection, delegated, calendar];
  if (approvals) sections.push(approvals);

  let packetIds: string[] | undefined;
  if (manifest) {
    const sectionSource: Record<string, string> = {
      progress: 'memory',
      'delegated-work': 'delegation',
      calendar: 'calendar',
      approvals: 'approvals',
    };
    const assembled = await assembleContext({
      manifest,
      now,
      budgetTokens: deps.budgetTokens,
      audit: deps.assemblerAudit,
      sources: sections.map((section) => ({
        source: sectionSource[section.id] ?? section.id,
        fetch: async (): Promise<ContextPacket[]> =>
          section.status === 'ok'
            ? [{
                packetId: `pkt_briefing_${section.id}`,
                source: sectionSource[section.id] ?? section.id,
                scope: manifest.scope,
                kind: 'live' as const,
                capturedAt: now.toISOString(),
                checkedAt: now.toISOString(),
                confidence: 1,
                sensitivity: manifest.scope === 'health' ? ('health' as const) : ('personal' as const),
                text: [section.headline, ...section.items].join('\n'),
                citation: `briefing:${section.id}@${now.toISOString()}`,
              }]
            : [],
      })).concat(deps.extraSources ?? []),
    });
    packetIds = assembled.includedIds;
    // Returned briefing is built from accepted content only: excluded
    // sections must not reappear in sections/spoken/needsUser/report.
    const included = new Set(assembled.includedIds);
    sections = sections.map((section) => {
      if (section.status !== 'ok' || included.has(`pkt_briefing_${section.id}`)) return section;
      excludedSections.push({ section: section.id, reason: 'assembler_excluded' });
      return {
        id: section.id,
        status: 'unavailable' as const,
        headline: `Section '${section.id}' excluded by the context budget; ask for it directly.`,
        items: [],
      };
    });
    if (!included.has('pkt_briefing_progress')) report = undefined;
  }

  const byId = new Map<string, BriefingSection>(sections.map((s) => [s.id, s]));
  const needsUser = [...(report?.needsUser ?? [])];
  for (const section of sections) {
    if (section.id === 'progress') continue;
    for (const item of section.needsUser ?? []) {
      if (!needsUser.includes(item)) needsUser.push(item);
    }
  }
  const spoken = [byId.get('progress')?.headline ?? ''];
  for (const id of ['delegated-work', 'calendar', 'approvals']) {
    const section = byId.get(id);
    if (section?.status === 'ok' && section.headline) spoken.push(section.headline);
  }

  const ownerId = deps.userId ?? manifest?.ownerId ?? config.userId ?? 'default';
  let debriefFooter: string | null = null;
  try {
    debriefFooter = getSecretaryMemoryCore().debriefBriefingFooter({
      ownerId,
      // Footer questions stay inside the briefing's partitions:
      // manifest scope + read partitions, else non-private scopes —
      // a projects briefing never surfaces a health question.
      // Partitions like `domain:code` / `persona:secretary` are not
      // debrief scopes; passing them through throws in the memory
      // core and silently killed the footer (Phase 1c fix).
      scopes: manifest
        ? [manifest.scope, ...manifest.memory.readPartitions].filter((s) =>
            /^[a-z0-9][a-z0-9-]{0,63}$/.test(s)
          )
        : ['projects', 'personal', 'briefing', 'side-conversation'],
      surfaceThreshold: deps.debriefSurfaceThreshold,
    });
  } catch (err) {
    console.error('[Secretary] debrief footer failed:', err);
  }
  if (debriefFooter && !needsUser.includes(debriefFooter)) needsUser.push(debriefFooter);
  const briefing: Briefing = {
    ...(manifest ? { manifestId: manifest.id, scope: manifest.scope, packetIds, excludedSections } : {}),
    generatedAt: now.toISOString(),
    persona,
    enabled,
    nextScheduledAt: next ? next.toISOString() : null,
    sections,
    spokenSummary: spoken.join(' ').replace(/\s+/g, ' ').trim(),
    debriefFooter,
    needsUser,
    ...(report ? { report } : {}),
  };
  // Capture scope is the most private scope the briefing could
  // contain: a health-authorized briefing summary must not land in
  // the freely-readable 'briefing' partition. Without a manifest the
  // content's provenance is unproved, so capture is skipped.
  const captureScope = manifest
    ? manifest.scope === 'health' || manifest.memory.readPartitions.includes('health')
      ? 'health'
      : manifest.scope === 'family' || manifest.memory.readPartitions.includes('family')
        ? 'family'
        : manifest.scope
    : null;
  if (deps.captureEpisodic !== false && captureScope) {
    captureEpisodicBestEffort({
      ownerId,
      scope: captureScope,
      manifestId: manifest?.id ?? null,
      source: 'briefing',
      text: [briefing.spokenSummary, ...sections.map((sec) => `${sec.id}: ${sec.headline}`)]
        .join('\n')
        .slice(0, 4000),
    });
  }
  return briefing;
}

// ---------------------------------------------------------------------------
// Signed webhook delivery (reuses webhooks.ts HMAC signing)
// ---------------------------------------------------------------------------

/**
 * Sign a briefing webhook body with the existing alert-webhook scheme:
 * `X-Eluvix-Signature: sha256=<HMAC-SHA256(secret,
 * "<timestamp>.<event>.<deliveryId>.<rawBody>")>`, event 'briefing.ready'.
 */
export function signBriefingWebhook(
  rawBody: string,
  secret: string,
  context: { timestamp: string; deliveryId: string }
): string {
  return computeWebhookHmacSignature(rawBody, secret, {
    timestamp: context.timestamp,
    event: 'briefing.ready',
    deliveryId: context.deliveryId,
  });
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

const defaultBriefingFetch: ConnectorFetch = (input, init) =>
  fetchWithPinnedDnsAndRedirects(input, init ?? {});

/**
 * POST a briefing to config.webhookUrl, signed when a secret is set.
 * Fail-closed: no URL = refused; non-loopback http = refused;
 * non-loopback without a resolvable secret = refused (briefings carry
 * progress data). Never throws for delivery failures.
 */
export async function deliverBriefingWebhook(
  briefing: Briefing,
  config: BriefingsConfig = {},
  fetchImpl: ConnectorFetch = defaultBriefingFetch,
  opts: { deliveryId?: string; timeoutMs?: number } = {}
): Promise<{ delivered: boolean; signed: boolean; status?: number; reason?: string }> {
  const url = (config.webhookUrl ?? '').trim();
  if (!url) return { delivered: false, signed: false, reason: 'no webhookUrl configured' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { delivered: false, signed: false, reason: 'webhookUrl does not parse' };
  }
  if (parsed.username || parsed.password) {
    return { delivered: false, signed: false, reason: 'credentials embedded in webhookUrl are not allowed' };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    return { delivered: false, signed: false, reason: 'webhookUrl must be https (http only for loopback)' };
  }

  let secret: string | undefined;
  if (typeof config.webhookSecret === 'string' && config.webhookSecret.trim()) {
    secret = (await resolveUpstreamSecret(config.webhookSecret)) ?? undefined;
    if (!secret) {
      return { delivered: false, signed: false, reason: 'webhook secret could not be resolved' };
    }
  }
  if (!secret && !loopback) {
    return { delivered: false, signed: false, reason: 'webhookSecret is required for non-loopback delivery' };
  }

  const timestamp = new Date().toISOString();
  const deliveryId =
    opts.deliveryId ?? `brief_${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16)}`;
  const rawBody = JSON.stringify({
    event: 'briefing.ready',
    timestamp,
    briefing,
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Eluvix-Event': 'briefing.ready',
    'X-Eluvix-Delivery': deliveryId,
    'X-Eluvix-Timestamp': timestamp,
  };
  if (secret) {
    headers['X-Eluvix-Signature'] = signBriefingWebhook(rawBody, secret, {
      timestamp,
      deliveryId,
    });
  }
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 8000, 100), 60_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('webhook timed out')), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
      allowLoopbackAndLan: loopback,
    });
    try { await res.body?.cancel(); } catch {}
    return res.ok
      ? { delivered: true, signed: Boolean(secret), status: res.status }
      : { delivered: false, signed: Boolean(secret), status: res.status, reason: `HTTP ${res.status}` };
  } catch (err) {
    return {
      delivered: false,
      signed: Boolean(secret),
      reason: err instanceof Error ? err.message : 'delivery failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
