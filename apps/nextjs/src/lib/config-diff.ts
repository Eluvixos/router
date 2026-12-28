import type { MemoryConfig, RouterConfig, UpstreamConfig } from '@eluvixos/router-core';

export interface UpstreamChange {
  id: string;
  name: string;
  /** Names of the fields that differ (values are never included — apiKey safe). */
  fields: string[];
}

export interface MemoryChange {
  kind: 'added' | 'removed' | 'changed';
  /** Names of the fields that differ (values are never included — apiKey safe). */
  fields: string[];
}

export interface ConfigDiff {
  added: UpstreamConfig[];
  removed: UpstreamConfig[];
  changed: UpstreamChange[];
  egressPolicy?: { from?: string; to?: string };
  memory?: MemoryChange;
  knowledgeChanged?: boolean;
  cacheChanged?: boolean;
  sandboxChanged?: boolean;
  consensusChanged?: boolean;
  fallbackChainsChanged?: boolean;
  cascadeChanged?: boolean;
  confidentialPolicyChanged?: boolean;
  quantizationPolicyChanged?: boolean;
  fabricPolicyChanged?: boolean;
  crsPolicyChanged?: boolean;
  paperclipChanged?: boolean;
  attentionPolicyChanged?: boolean;
  vectorcraftChanged?: boolean;
  artcraftChanged?: boolean;
  strategyChanged?: boolean;
  fallbackStrategyChanged?: boolean;
  promptGuardChanged?: boolean;
  privacyGuardChanged?: boolean;
  ztAgentChanged?: boolean;
  secretaryChanged?: boolean;
  switchyardChanged?: boolean;
  modelGatewayChanged?: boolean;
  isEmpty: boolean;
}

const COMPARED_FIELDS: Array<keyof UpstreamConfig> = [
  'name',
  'type',
  'endpoint',
  'priority',
  'models',
  'costPer1kTokens',
  'maxComplexityScore',
  'maxContextTokens',
  'maxParallelRequests',
  'monthlySpendLimit',
  'tier',
  'capabilities',
  'apiKey',
  'organization',
  'harness',
  'antigravity',
  'codex',
  'claudeCode',
  'disaggregation',
  'confidential',
  'quantization',
  'fabric',
  'crs',
  'vectorcraft',
  'artcraft',
  'attentionKernel',
  'ramalama',
  'comfyui',
  'audio',
  'vllmRecipe',
  'vllmOffload',
  'llamacpp',
  'eluvixPeer',
];

const MEMORY_FIELDS: Array<keyof MemoryConfig> = [
  'enabled',
  'provider',
  'endpoint',
  'apiKey',
  'recallBudgetTokens',
  'recallTimeoutMs',
  'writeBack',
  'autoCommitTurns',
  'allowCloudEgress',
  'cloudMode',
  'openviking'
];

function fieldDiffers(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
}

/**
 * Diff the top-level memory section. It is a single settings block rather
 * than a list, so it reports as added / removed / changed with the field
 * NAMES that differ — including allowCloudEgress, whose flip changes
 * whether recalled memories may leave the machine and must never be
 * invisible in the apply confirmation (bug hunt finding 4).
 */
function diffMemory(
  current: MemoryConfig | undefined,
  next: MemoryConfig | undefined
): MemoryChange | undefined {
  if (!current && !next) return undefined;
  if (!current && next) {
    return { kind: 'added', fields: MEMORY_FIELDS.filter(f => next[f] !== undefined) };
  }
  if (current && !next) {
    return { kind: 'removed', fields: MEMORY_FIELDS.filter(f => current[f] !== undefined) };
  }
  const fields = MEMORY_FIELDS.filter(f => fieldDiffers(current![f], next![f]));
  return fields.length > 0 ? { kind: 'changed', fields } : undefined;
}

/**
 * Diff two router configs by upstream id: what an authoritative apply of
 * `next` would add, remove, and change relative to `current`. Used by the
 * routing editor to show the user exactly what an apply will do —
 * including the removals — before anything is written. A null `current`
 * (live config unavailable) reports every upstream as added.
 */
export function diffRouterConfigs(current: RouterConfig | null, next: RouterConfig): ConfigDiff {
  const currentById = new Map((current?.upstreams ?? []).map(u => [u.id, u]));
  const nextById = new Map((next.upstreams ?? []).map(u => [u.id, u]));

  const added: UpstreamConfig[] = [];
  const removed: UpstreamConfig[] = [];
  const changed: UpstreamChange[] = [];

  for (const upstream of next.upstreams ?? []) {
    const before = currentById.get(upstream.id);
    if (!before) {
      added.push(upstream);
      continue;
    }
    const fields = COMPARED_FIELDS.filter(f => fieldDiffers((before as any)[f], (upstream as any)[f]));
    if (fields.length > 0) {
      changed.push({ id: upstream.id, name: upstream.name, fields });
    }
  }
  for (const upstream of current?.upstreams ?? []) {
    if (!nextById.has(upstream.id)) {
      removed.push(upstream);
    }
  }

  const egressPolicy =
    (current?.egressPolicy ?? undefined) !== (next.egressPolicy ?? undefined)
      ? { from: current?.egressPolicy, to: next.egressPolicy }
      : undefined;

  const memory = diffMemory(current?.memory, next.memory);
  const knowledgeChanged = fieldDiffers((current as any)?.knowledge, (next as any).knowledge) || undefined;
  const cacheChanged = fieldDiffers((current as any)?.cache, (next as any).cache) || undefined;
  const sandboxChanged = fieldDiffers((current as any)?.sandbox, (next as any).sandbox) || undefined;
  const consensusChanged = fieldDiffers((current as any)?.consensusGroups, (next as any).consensusGroups) || undefined;
  const fallbackChainsChanged = fieldDiffers((current as any)?.fallbackChains, (next as any).fallbackChains) || undefined;
  const cascadeChanged = fieldDiffers((current as any)?.cascade, (next as any).cascade) || undefined;
  const normalizePolicy = (val: unknown): string => {
    return typeof val === 'string' && val.trim() && val !== 'disabled' ? val.trim() : 'disabled';
  };
  const confidentialPolicyChanged =
    fieldDiffers(
      normalizePolicy(current?.switchyard?.confidentialPolicy || (current as any)?.confidentialPolicy),
      normalizePolicy(next.switchyard?.confidentialPolicy || (next as any).confidentialPolicy)
    ) || undefined;
  const quantizationPolicyChanged =
    fieldDiffers(
      normalizePolicy(current?.switchyard?.quantizationPolicy || (current as any)?.quantizationPolicy),
      normalizePolicy(next.switchyard?.quantizationPolicy || (next as any).quantizationPolicy)
    ) || undefined;
  const fabricPolicyChanged =
    fieldDiffers(
      normalizePolicy(current?.switchyard?.fabricPolicy || (current as any)?.fabricPolicy),
      normalizePolicy(next.switchyard?.fabricPolicy || (next as any).fabricPolicy)
    ) || undefined;
  const crsPolicyChanged =
    fieldDiffers(
      normalizePolicy(current?.switchyard?.crsPolicy || (current as any)?.crsPolicy),
      normalizePolicy(next.switchyard?.crsPolicy || (next as any).crsPolicy)
    ) || undefined;
  const attentionPolicyChanged =
    fieldDiffers(
      normalizePolicy(current?.switchyard?.attentionPolicy || (current as any)?.attentionPolicy),
      normalizePolicy(next.switchyard?.attentionPolicy || (next as any).attentionPolicy)
    ) || undefined;
  const vectorcraftChanged =
    fieldDiffers((current as any)?.vectorcraft, (next as any).vectorcraft) || undefined;
  const artcraftChanged =
    fieldDiffers((current as any)?.artcraft, (next as any).artcraft) || undefined;

  const strategyChanged = fieldDiffers((current as any)?.strategy, (next as any).strategy) || undefined;
  const fallbackStrategyChanged = fieldDiffers((current as any)?.fallbackStrategy, (next as any).fallbackStrategy) || undefined;
  const promptGuardChanged = fieldDiffers((current as any)?.promptGuard, (next as any).promptGuard) || undefined;
  const privacyGuardChanged = fieldDiffers((current as any)?.privacyGuard, (next as any).privacyGuard) || undefined;
  const ztAgentChanged = fieldDiffers((current as any)?.ztAgent, (next as any).ztAgent) || undefined;
  const secretaryChanged =
    (fieldDiffers((current as any)?.briefings, (next as any).briefings) ||
      fieldDiffers((current as any)?.calendar, (next as any).calendar) ||
      fieldDiffers((current as any)?.approvals, (next as any).approvals) ||
      fieldDiffers((current as any)?.secretary, (next as any).secretary)) ||
    undefined;
  const switchyardChanged = fieldDiffers((current as any)?.switchyard, (next as any).switchyard) || undefined;
  const modelGatewayChanged = fieldDiffers((current as any)?.modelGateway, (next as any).modelGateway) || undefined;
  const paperclipChanged =
    fieldDiffers(
      (current as any)?.integrations?.paperclip,
      (next as any)?.integrations?.paperclip
    ) || undefined;

  return {
    added,
    removed,
    changed,
    egressPolicy,
    memory,
    knowledgeChanged,
    cacheChanged,
    sandboxChanged,
    consensusChanged,
    fallbackChainsChanged,
    cascadeChanged,
    confidentialPolicyChanged,
    quantizationPolicyChanged,
    fabricPolicyChanged,
    crsPolicyChanged,
    attentionPolicyChanged,
    vectorcraftChanged,
    artcraftChanged,
    strategyChanged,
    fallbackStrategyChanged,
    promptGuardChanged,
    privacyGuardChanged,
    ztAgentChanged,
    secretaryChanged,
    switchyardChanged,
    modelGatewayChanged,
    paperclipChanged,
    isEmpty:
      added.length === 0 &&
      removed.length === 0 &&
      changed.length === 0 &&
      !egressPolicy &&
      !memory &&
      !knowledgeChanged &&
      !cacheChanged &&
      !sandboxChanged &&
      !consensusChanged &&
      !fallbackChainsChanged &&
      !cascadeChanged &&
      !confidentialPolicyChanged &&
      !quantizationPolicyChanged &&
      !fabricPolicyChanged &&
      !crsPolicyChanged &&
      !attentionPolicyChanged &&
      !vectorcraftChanged &&
      !artcraftChanged &&
      !strategyChanged &&
      !fallbackStrategyChanged &&
      !promptGuardChanged &&
      !privacyGuardChanged &&
      !ztAgentChanged &&
      !secretaryChanged &&
      !switchyardChanged &&
      !modelGatewayChanged &&
      !paperclipChanged
  };
}
