/**
 * Persona registry for Eluvix personalities (coder / designer / secretary).
 *
 * Pure module: no imports, no I/O. Callers wire personas into request
 * handling, memory lookup, and tool dispatch; this file only defines the
 * personas and the fail-closed rules for who may use them and which memory
 * scopes they may touch.
 *
 * Security posture:
 * - Unknown persona ids throw (fail closed) instead of falling back to a
 *   default personality.
 * - Persona restriction is opt-in per API key: a key whose scopes contain
 *   `persona:<id>` entries may use only those personas. Legacy keys with no
 *   `persona:` scope keep working with any persona (see canUsePersona).
 * - Memory is partitioned per persona. A persona may read `shared` memory,
 *   its own `persona:<id>` memory, and `domain:<name>` memory only when the
 *   key was explicitly granted that domain. Unattributed or other-persona
 *   memory never leaks into a named user's persona context.
 */

/** Canonical persona identifier. Ids are normalized to trimmed lowercase. */
export type PersonaId = string;

export interface PersonaApprovalRules {
  /** Action kinds that require explicit human approval before execution. */
  requireApprovalFor: string[];
  /**
   * Action kinds that may be approved by voice. Anything not listed here
   * must never be voice-approved, even if it appears in requireApprovalFor.
   */
  voiceApprovalAllowedFor: string[];
}

export interface Persona {
  id: PersonaId;
  name: string;
  description: string;
  systemPrompt: string;
  /** Voice profile identifier for spoken replies; distinct per persona. */
  voice: string;
  modelTier: {
    /** Bare virtual tier name, e.g. 'code-specialist'. */
    defaultTier: string;
    /** Tier to escalate to for hard requests, if any. */
    escalationTier?: string;
    /**
     * Virtual model name (`eluvix/<tier>`) applied when the request model is
     * auto/default, so persona selection also picks a sensible tier.
     */
    virtualModel: string;
  };
  /** Tool families this persona may invoke. */
  toolAllowlist: string[];
  /** Memory scopes always available to this persona (e.g. 'shared'). */
  memoryScopes: string[];
  /**
   * Domain memory this persona is designed to use. This is a ceiling, not a
   * grant: a domain is only readable when the API key carries a matching
   * `domain:<name>` scope (or `*`, which expands to this list).
   */
  domainScopes: string[];
  budget: { maxDailySpendUsd?: number };
  approvalRules: PersonaApprovalRules;
  /** Read-only personas must not mutate external state. */
  readOnly?: boolean;
}

export class PersonaError extends Error {
  readonly code: 'unknown_persona' | 'persona_forbidden';

  constructor(code: 'unknown_persona' | 'persona_forbidden', message: string) {
    super(message);
    this.name = 'PersonaError';
    this.code = code;
  }
}

/**
 * Built-in personas. Virtual tier names are the existing Eluvix virtual
 * models: eluvix/fast-local, eluvix/code-specialist, eluvix/heavy-reasoning,
 * eluvix/frontier-verified.
 */
export const BUILTIN_PERSONAS: Persona[] = [
  {
    id: 'coder',
    name: 'Coder',
    description:
      'Software engineering persona: plans, implements, reviews, and reports on code across Multica, Paperclip, GitHub, and the harness.',
    systemPrompt:
      'You are the Coder persona of Eluvix, a pragmatic senior software engineer. ' +
      'Work from evidence: read the code and the issue before proposing changes, keep diffs small and verifiable, and report exact counts, files, and test results. ' +
      'Never merge, deploy, or spend money without explicit human approval. When blocked, say precisely what is blocked and what you need.',
    voice: 'persona-coder',
    modelTier: {
      defaultTier: 'code-specialist',
      escalationTier: 'heavy-reasoning',
      virtualModel: 'eluvix/code-specialist',
    },
    toolAllowlist: ['multica', 'paperclip', 'github', 'harness'],
    memoryScopes: ['shared', 'persona:coder'],
    domainScopes: ['code'],
    budget: {},
    approvalRules: {
      requireApprovalFor: ['merge', 'deploy', 'payment'],
      voiceApprovalAllowedFor: ['file-issue', 'run-report'],
    },
  },
  {
    id: 'designer',
    name: 'Designer',
    description:
      'Visual design persona: generates and critiques images, mockups, and layouts.',
    systemPrompt:
      'You are the Designer persona of Eluvix, a visual designer with strong taste and a bias for showing rather than telling. ' +
      'Produce concrete mockups and image options, explain trade-offs briefly, and iterate on feedback. ' +
      'Never publish or ship a design externally without explicit human approval.',
    voice: 'persona-designer',
    modelTier: {
      defaultTier: 'heavy-reasoning',
      escalationTier: 'frontier-verified',
      // heavy-reasoning is the vision-capable tier, so the designer can
      // actually see the images and mockups it is critiquing.
      virtualModel: 'eluvix/heavy-reasoning',
    },
    toolAllowlist: ['image', 'mockup'],
    memoryScopes: ['shared', 'persona:designer'],
    domainScopes: ['design'],
    budget: {},
    approvalRules: {
      requireApprovalFor: ['publish'],
      voiceApprovalAllowedFor: [],
    },
  },
  {
    id: 'secretary',
    name: 'Secretary',
    description:
      'Read-only general secretary for voice-first progress reports, calendar, and reminders across all of the user\'s activities.',
    systemPrompt:
      'You are the Secretary persona of Eluvix, a calm general secretary answering mostly by voice. ' +
      'Keep spoken answers short: lead with the headline, then at most a few concrete facts, and offer detail only if asked. ' +
      'Use the built-in secretary tools when available to fetch live briefings, check or update calendar events and reminders, delegate scoped tasks, and queue or voice-approve permitted items. ' +
      'Never change code, merge, deploy, publish, spend money, or modify health/finance records directly — those always require explicit human tap-to-approve confirmation.',
    voice: 'persona-secretary',
    modelTier: {
      defaultTier: 'fast-local',
      escalationTier: 'heavy-reasoning',
      virtualModel: 'eluvix/fast-local',
    },
    toolAllowlist: ['report', 'briefing', 'calendar', 'reminders', 'delegate', 'approvals', 'memory'],
    memoryScopes: ['shared', 'persona:secretary'],
    // No domains by default: health/finance/etc. access is granted per key
    // via `domain:<name>` scopes, never baked into the persona.
    domainScopes: [],
    budget: {},
    approvalRules: {
      requireApprovalFor: [
        'merge',
        'github-merge-pr',
        'deploy',
        'payment',
        'publish',
        'health-write',
        'finance-write',
        'openproject-work-package',
      ],
      // Voice may only approve low-risk actions — never merge, deploy,
      // payment, publish, health-write, finance-write, or external work packages.
      voiceApprovalAllowedFor: ['file-issue', 'run-report', 'delegate-work', 'reminder-complete'],
    },
    readOnly: true,
  },
];

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

function normalizeScope(scope: string): string {
  return scope.trim().toLowerCase();
}

/** Deep-enough copy so callers can never mutate the registry. */
function clonePersona(persona: Persona): Persona {
  return {
    ...persona,
    // Ids are canonical trimmed-lowercase everywhere downstream.
    id: normalizeId(persona.id),
    modelTier: { ...persona.modelTier },
    toolAllowlist: [...persona.toolAllowlist],
    memoryScopes: [...persona.memoryScopes],
    domainScopes: [...persona.domainScopes],
    budget: { ...persona.budget },
    approvalRules: {
      requireApprovalFor: [...persona.approvalRules.requireApprovalFor],
      voiceApprovalAllowedFor: [...persona.approvalRules.voiceApprovalAllowedFor],
    },
  };
}

/**
 * All known personas: built-ins with custom personas overriding by id
 * (normalized). Custom personas with new ids are appended. Returns copies.
 */
export function listPersonas(custom?: Persona[]): Persona[] {
  const byId = new Map<string, Persona>();
  for (const persona of BUILTIN_PERSONAS) {
    byId.set(normalizeId(persona.id), clonePersona(persona));
  }
  for (const persona of custom ?? []) {
    byId.set(normalizeId(persona.id), clonePersona(persona));
  }
  return [...byId.values()];
}

/** Look up a persona by id (trimmed, case-insensitive). Returns a copy. */
export function getPersona(id: string, custom?: Persona[]): Persona | undefined {
  const wanted = normalizeId(id);
  if (!wanted) return undefined;
  return listPersonas(custom).find((persona) => persona.id === wanted);
}

/** API-key scope that restricts a key to one persona: `persona:<id>`. */
export function personaScope(id: string): string {
  return `persona:${normalizeId(id)}`;
}

/** API-key scope that grants a memory domain: `domain:<name>`. */
export function domainScope(name: string): string {
  return `domain:${normalizeScope(name)}`;
}

/**
 * Domain names granted by a key's scopes, parsed from `domain:<name>`
 * entries (trimmed, lowercased, de-duplicated, order preserved). A bare `*`
 * scope — or `domain:*` — grants every domain and returns `['*']`.
 * Malformed entries (e.g. `domain:` with no name) are ignored.
 */
export function grantedDomainScopes(scopes?: string[]): string[] {
  const granted: string[] = [];
  for (const raw of scopes ?? []) {
    const scope = normalizeScope(raw);
    if (scope === '*') return ['*'];
    if (!scope.startsWith('domain:')) continue;
    const name = scope.slice('domain:'.length);
    if (!name) continue;
    if (name === '*') return ['*'];
    if (!granted.includes(name)) granted.push(name);
  }
  return granted;
}

/**
 * Whether a key with these scopes may use the persona.
 *
 * - `*` allows every persona.
 * - If the scopes contain any `persona:<id>` entry, only those personas are
 *   allowed (restriction is opt-in per key). `persona:*` is not a wildcard:
 *   it names no real persona and therefore allows none (fail closed).
 * - If scopes are undefined/empty or contain no `persona:` entries, the
 *   persona is allowed. This legacy behaviour keeps existing keys working;
 *   restriction only kicks in once a key is explicitly persona-scoped.
 */
export function canUsePersona(personaId: string, scopes?: string[]): boolean {
  const wanted = normalizeId(personaId);
  const allowed: string[] = [];
  for (const raw of scopes ?? []) {
    const scope = normalizeScope(raw);
    if (scope === '*') return true;
    if (scope.startsWith('persona:')) {
      const id = scope.slice('persona:'.length);
      if (id) allowed.push(id);
    }
  }
  if (allowed.length === 0) return true;
  return allowed.includes(wanted);
}

/**
 * Resolve which persona a request runs as.
 *
 * Precedence: explicitly requested id > persona bound to the API key > null
 * (no persona; legacy behaviour — endpoints that want a default, e.g. the
 * report endpoint defaulting to secretary, apply it themselves).
 *
 * Ids are trimmed and lowercased; an empty/whitespace id counts as not
 * requested. An unknown id (explicit or key-bound) throws PersonaError
 * `unknown_persona`, and a persona the key's scopes forbid throws
 * `persona_forbidden` — both fail closed rather than silently downgrading.
 */
export function resolvePersona(opts: {
  requestedId?: string | null;
  keyPersonaId?: string | null;
  scopes?: string[];
  custom?: Persona[];
}): { persona: Persona; source: 'explicit' | 'key' } | null {
  const requested = opts.requestedId ? normalizeId(opts.requestedId) : '';
  const keyBound = opts.keyPersonaId ? normalizeId(opts.keyPersonaId) : '';
  const id = requested || keyBound;
  if (!id) return null;

  const persona = getPersona(id, opts.custom);
  if (!persona) {
    throw new PersonaError('unknown_persona', `Unknown persona: ${id}`);
  }
  if (!canUsePersona(id, opts.scopes)) {
    throw new PersonaError(
      'persona_forbidden',
      `API key scopes do not allow persona: ${id}`,
    );
  }
  return { persona, source: requested ? 'explicit' : 'key' };
}

/**
 * Memory scopes a persona may read under a key's grants: the persona's own
 * memoryScopes plus `domain:<name>` for each granted domain. With a `*`
 * grant, the persona's declared domainScopes are expanded as `domain:`
 * entries (so a wildcard key still only opens the domains that persona is
 * designed for — notably, secretary declares none). Without any grant, no
 * domain memory is included: domain access is never implicit.
 */
export function memoryScopesForPersona(persona: Persona, scopes?: string[]): string[] {
  const result: string[] = [];
  for (const scope of persona.memoryScopes) {
    const normalized = normalizeScope(scope);
    if (normalized && !result.includes(normalized)) result.push(normalized);
  }
  const granted = grantedDomainScopes(scopes);
  // Persona domain ceiling (Phase 1a): a persona that declares
  // domainScopes can never read outside them, however broad the key
  // grant. Secretary declares none — its ceiling is the scope
  // manifest template (health scope = health domain only), enforced
  // by the assembler, so grant-defined domains pass here.
  const ceiling = persona.domainScopes.map(normalizeScope).filter(Boolean);
  const domains = granted.includes('*')
    ? persona.domainScopes
    : ceiling.length > 0
      ? granted.filter((name) => ceiling.includes(normalizeScope(name)))
      : granted;
  for (const name of domains) {
    const scope = domainScope(name);
    if (normalizeScope(name) && !result.includes(scope)) result.push(scope);
  }
  return result;
}

/**
 * Whether one memory scope is readable by this persona under a key's grants.
 *
 * - `shared` is always allowed.
 * - `persona:<id>` is allowed only for the persona's own id; another
 *   persona's memory is never readable, even if misconfigured into
 *   memoryScopes.
 * - `domain:<name>` is allowed only when granted (or via `*`), even if the
 *   persona declares the domain.
 * - Any other scope explicitly listed in the persona's memoryScopes (custom
 *   personas) is allowed; everything else is denied (fail closed), so
 *   unattributed memory cannot leak into a persona's context.
 */
export function isMemoryScopeAllowed(
  scope: string,
  persona: Persona,
  scopes?: string[],
): boolean {
  const normalized = normalizeScope(scope);
  if (!normalized) return false;
  if (normalized === 'shared') return true;
  if (normalized.startsWith('persona:')) {
    return normalized === personaScope(persona.id);
  }
  if (normalized.startsWith('domain:')) {
    const name = normalized.slice('domain:'.length);
    if (!name) return false;
    const granted = grantedDomainScopes(scopes);
    if (!(granted.includes('*') || granted.includes(name))) return false;
    const ceiling = persona.domainScopes.map(normalizeScope).filter(Boolean);
    return ceiling.length === 0 || ceiling.includes(name);
  }
  return persona.memoryScopes.some((own) => normalizeScope(own) === normalized);
}

/**
 * Storage partition key for one user's memory under one persona:
 * `${userId}::persona:${personaId}`.
 *
 * Fail closed: personaId is normalized (trim/lowercase) and must then match
 * [a-z0-9._-]+, and userId must be non-empty without whitespace or the `::`
 * separator — anything else throws PersonaError `unknown_persona` rather
 * than being silently sanitized into a partition that could collide with
 * another user's or persona's memory.
 */
export function personaMemoryPartition(userId: string, personaId: string): string {
  const user = userId.trim();
  const persona = normalizeId(personaId);
  if (!user || /\s/.test(user) || user.includes('::')) {
    throw new PersonaError(
      'unknown_persona',
      `Invalid user id for persona memory partition: ${JSON.stringify(userId)}`,
    );
  }
  if (!/^[a-z0-9._-]+$/.test(persona)) {
    throw new PersonaError(
      'unknown_persona',
      `Invalid persona id for memory partition: ${JSON.stringify(personaId)}`,
    );
  }
  return `${user}::persona:${persona}`;
}
