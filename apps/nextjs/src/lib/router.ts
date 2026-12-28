import {
  Eluvix,
  RouterConfig,
  approvalsBriefingSection,
  calendarBriefingSection,
  composeBriefing,
  createApprovalService,
  createCalendarService,
  createDbApprovalStore,
  createDbCalendarStore,
  createDbDelegationStore,
  createDelegationService,
  delegatedWorkReportSection,
  getAppPaths,
  getDb,
  getSecretaryMemoryCore,
  isSecretReference,
  redactZtAgentConfigForApi,
  runSecretaryMaintenanceTick,
  SECRETARY_SCOPE_IDS,
  startBriefingScheduler,
} from '@eluvixos/router-core';
import { ANTIGRAVITY_CLI_BINARIES, getDeniedCliDirs } from '@eluvixos/router-core/cli-exec';
import { eluvixPeerEndpointProblem, normalizeSha256Fingerprint } from '@eluvixos/router-core/eluvix-peer';
import { DEFAULT_CONFIG } from './default-config';
import fs from 'node:fs';
import path from 'node:path';

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

export function getConfigPath(): string {
  if (process.env.ELUVIX_CONFIG_PATH) {
    return process.env.ELUVIX_CONFIG_PATH;
  }
  const { configDir } = getAppPaths('eluvix');
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  return path.join(configDir, 'config.json');
}

function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export interface LoadedConfigSanitization {
  config: RouterConfig;
  warnings: string[];
  /** True when any repair, drop, or migration changed the loaded value. */
  changed: boolean;
  /** True when the loaded value was a recognizable config object, so persisting repairs over the file is safe. */
  recognizable: boolean;
}

/**
 * Validate and migrate a config loaded from disk.
 *
 * saveConfig() rejects an invalid config outright, but the file on disk can
 * still be hand-edited, written by an older build, or corrupted — and until
 * now loadConfig() fed it to the router unchecked. This applies the same
 * per-upstream rules as validateConfig() with load-appropriate semantics:
 * repair what is safely repairable, drop what is not (with a warning for
 * each change), and fall back to the shipped defaults only when nothing
 * usable remains. A config that is already valid passes through untouched.
 */
export function sanitizeLoadedConfig(raw: unknown): LoadedConfigSanitization {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).upstreams)) {
    return {
      config: structuredClone(DEFAULT_CONFIG),
      warnings: ['Saved config is not a recognizable router config; using the shipped defaults'],
      changed: true,
      recognizable: false
    };
  }

  const warnings: string[] = [];
  const source = raw as Record<string, any>;
  const config: Record<string, any> = { ...source };

  if (config.egressPolicy !== undefined && config.egressPolicy !== 'local-only' && config.egressPolicy !== 'allow-egress') {
    warnings.push(`Dropping invalid "egressPolicy" value ${JSON.stringify(config.egressPolicy)} (expected "local-only" or "allow-egress"); the legacy default applies`);
    delete config.egressPolicy;
  }

  if (config.memory !== undefined) {
    if (!config.memory || typeof config.memory !== 'object') {
      warnings.push('Dropping invalid "memory" config (expected an object)');
      delete config.memory;
    } else {
      if (
        config.memory.provider !== undefined &&
        !['builtin', 'openviking', 'mem0', 'graphiti', 'lightrag', 'cognee', 'supermemory', 'claudemem', 'mempalace'].includes(config.memory.provider)
      ) {
        warnings.push(`Repairing invalid memory.provider ${JSON.stringify(config.memory.provider)} to "builtin"`);
        config.memory = { ...config.memory, provider: 'builtin' };
      }
      if (
        config.memory.cloudMode !== undefined &&
        !['filter', 'strip'].includes(config.memory.cloudMode)
      ) {
        warnings.push(`Repairing invalid memory.cloudMode ${JSON.stringify(config.memory.cloudMode)} to "filter"`);
        config.memory = { ...config.memory, cloudMode: 'filter' };
      }
    }
  }

  if (config.promptGuard !== undefined) {
    if (!config.promptGuard || typeof config.promptGuard !== 'object') {
      warnings.push('Dropping invalid "promptGuard" config (expected an object)');
      delete config.promptGuard;
    } else if (
      config.promptGuard.mode !== undefined &&
      config.promptGuard.mode !== 'heuristic'
    ) {
      // Audit M-11: the 'classifier'/'llm-guard' modes were declared for
      // years but never implemented, and are now removed. A config on disk
      // carrying one must not brick startup — coerce it to the heuristic
      // guard with block enforcement and say so.
      const removedMode = config.promptGuard.mode;
      const repaired: Record<string, any> = { ...config.promptGuard, mode: 'heuristic' };
      if (repaired.enforcementAction === undefined && repaired.action === undefined) {
        repaired.enforcementAction = 'block';
      }
      config.promptGuard = repaired;
      warnings.push(
        `Coerced removed promptGuard.mode ${JSON.stringify(removedMode)} to "heuristic" (enforcementAction: ${JSON.stringify(repaired.enforcementAction)}); the 'classifier' and 'llm-guard' modes were never implemented and have been removed`
      );
    }
    if (
      config.promptGuard &&
      typeof config.promptGuard === 'object' &&
      config.promptGuard.neuralClassifier !== undefined
    ) {
      const nc = config.promptGuard.neuralClassifier;
      if (!nc || typeof nc !== 'object' || Array.isArray(nc)) {
        warnings.push('Dropping invalid "promptGuard.neuralClassifier" (expected an object)');
        const copy = { ...config.promptGuard };
        delete copy.neuralClassifier;
        config.promptGuard = copy;
      } else if (nc.enabled === true && (typeof nc.upstreamId !== 'string' || !nc.upstreamId.trim())) {
        warnings.push('Disabling "promptGuard.neuralClassifier" because upstreamId is missing');
        config.promptGuard = {
          ...config.promptGuard,
          neuralClassifier: { ...nc, enabled: false },
        };
      }
    }
  }

  if (config.ztAgent !== undefined) {
    if (!config.ztAgent || typeof config.ztAgent !== 'object' || Array.isArray(config.ztAgent)) {
      warnings.push('Dropping invalid "ztAgent" config (expected an object)');
      delete config.ztAgent;
    } else if (
      config.ztAgent.mode !== undefined &&
      !['observe', 'inline', 'enforced'].includes(String(config.ztAgent.mode))
    ) {
      warnings.push(
        `Repairing invalid ztAgent.mode ${JSON.stringify(config.ztAgent.mode)} to "enforced"`
      );
      config.ztAgent = { ...config.ztAgent, mode: 'enforced' };
    }
  }

  const upstreams: any[] = [];
  source.upstreams.forEach((rawUpstream: any, index: number) => {
    let upstream = rawUpstream;
    // Audit C1 migration: legacy configs compiled with
    // allowSelfSignedLan:true and no pin/CA are repaired to false
    // (system-CA verification) instead of dropping the peer upstream.
    const peer = upstream?.eluvixPeer;
    if (
      peer && typeof peer === 'object' && peer.allowSelfSignedLan === true &&
      !normalizeSha256Fingerprint(peer.tlsFingerprintSha256) &&
      !(typeof peer.caCertPem === 'string' && peer.caCertPem.trim())
    ) {
      upstream = { ...upstream, eluvixPeer: { ...peer, allowSelfSignedLan: false } };
      warnings.push(
        `Repaired upstream "${upstream.id}": allowSelfSignedLan without a TLS pin/CA is no longer trusted; set to false (probe and pin the peer certificate to use self-signed TLS)`
      );
    }
    const problem = upstreamProblem(upstream);
    if (problem) {
      const label = upstream && typeof upstream === 'object' && typeof upstream.id === 'string' ? ` "${upstream.id}"` : ` at index ${index}`;
      warnings.push(`Dropping invalid upstream${label}: ${problem}`);
    } else {
      upstreams.push(upstream);
    }
  });

  if (upstreams.length === 0) {
    warnings.push('Saved config has no valid upstreams; using the shipped defaults');
    return { config: structuredClone(DEFAULT_CONFIG), warnings, changed: true, recognizable: true };
  }
  config.upstreams = upstreams;

  // Auto-migrate stale placeholder models (lemonade-general, lemonade-code)
  const lemonadeUpstream = upstreams.find(u => u.type === 'lemonade' || u.id === 'local-lemonade');
  if (lemonadeUpstream && Array.isArray(lemonadeUpstream.models)) {
    if (lemonadeUpstream.models.includes('lemonade-general') || lemonadeUpstream.models.includes('lemonade-code')) {
      lemonadeUpstream.models = ['llama3.2-1b-FLM', 'Qwen3.5-4B-MTP-GGUF', '*'];
      warnings.push('Migrated stale placeholder models in Lemonade config to real models');
    }
  }

  if (config.secretary !== undefined) {
    if (!config.secretary || typeof config.secretary !== 'object' || Array.isArray(config.secretary)) {
      warnings.push('Dropping invalid "secretary" config (expected an object)');
      delete config.secretary;
    } else if (
      config.secretary.defaultScope !== undefined &&
      !(SECRETARY_SCOPE_IDS as readonly string[]).includes(String(config.secretary.defaultScope).trim().toLowerCase())
    ) {
      warnings.push(
        `Repairing invalid secretary.defaultScope ${JSON.stringify(config.secretary.defaultScope)} to "personal"`
      );
      config.secretary = { ...config.secretary, defaultScope: 'personal' };
    }
  }

  return { config: config as RouterConfig, warnings, changed: warnings.length > 0, recognizable: true };
}

function loadConfig(): RouterConfig {
  try {
    const configFile = getConfigPath();
    if (fs.existsSync(/*turbopackIgnore: true*/ configFile)) {
      const data = fs.readFileSync(/*turbopackIgnore: true*/ configFile, 'utf-8');
      const parsed = JSON.parse(data);
      const { config, warnings, changed, recognizable } = sanitizeLoadedConfig(parsed);
      for (const warning of warnings) {
        console.warn(`[Eluvix] Config on load: ${warning}`);
      }
      if (changed && recognizable) {
        try {
          atomicWriteFile(configFile, JSON.stringify(config, null, 2));
        } catch {}
      }
      return config;
    }
  } catch (err) {
    console.warn('[Eluvix] Failed to read config file, using defaults:', err);
  }
  // Clone: the Eluvix constructor sorts config.upstreams in place, and the
  // canonical DEFAULT_CONFIG must never be mutated by a live router.
  return structuredClone(DEFAULT_CONFIG);
}

let activeConfig: RouterConfig = loadConfig();
let activeRouter: Eluvix = new Eluvix(activeConfig);
let activeProviderAgent: EluvixProviderAgent | null = null;

let secretarySchedulerHandle: { stop: () => void } | null = null;

function ensureSecretaryBackgroundScheduler(): void {
  if (secretarySchedulerHandle) return;
  if (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.VITEST) ||
    process.env.ELUVIX_DISABLE_SCHEDULER === '1'
  ) {
    return;
  }
  const cfg = activeConfig as any;
  if (!cfg?.briefings?.schedulerEnabled && !cfg?.secretary?.memory?.autoRetentionEnabled) {
    return;
  }
  secretarySchedulerHandle = startBriefingScheduler({
    intervalMs: 60_000,
    tick: async () => {
      const currentCfg = activeConfig as any;
      if (!currentCfg?.briefings?.schedulerEnabled && !currentCfg?.secretary?.memory?.autoRetentionEnabled) {
        return;
      }
      const db = getDb();
      const calSvc = createCalendarService({ store: createDbCalendarStore(db) });
      const delSvc = createDelegationService({
        config: currentCfg?.delegation,
        store: createDbDelegationStore(db),
      });
      const aprSvc = createApprovalService({
        store: createDbApprovalStore(db),
        config: currentCfg?.approvals,
        delegationService: currentCfg?.delegation?.multica ? delSvc : undefined,
        calendarService: calSvc,
      });
      const memoryCore = getSecretaryMemoryCore({
        guardConfig: {
          promptGuard: currentCfg?.promptGuard,
          privacyGuard: currentCfg?.privacyGuard,
        },
      });
      const ownerId = currentCfg?.briefings?.userId || 'default';
      await runSecretaryMaintenanceTick({
        db,
        // Briefing delivery is owned by the instrumentation-started
        // scheduler (src/lib/briefing-scheduler.ts), which composes
        // through the manifest-gated secretary path. This background
        // tick runs only the debrief + retention phases; leaving the
        // briefing phase enabled here would race the other scheduler
        // for the same slot claim with a different composer.
        // (POST /api/v1/secretary/tick still runs all three phases
        // on explicit authenticated request.)
        briefingsConfig: { ...currentCfg?.briefings, schedulerEnabled: false },
        memoryConfig: currentCfg?.secretary?.memory,
        memoryCore,
        ownerId,
        composeBriefingForUser: async (userId) =>
          composeBriefing({
            config: currentCfg?.briefings,
            userId,
            debriefSurfaceThreshold: currentCfg?.secretary?.memory?.debriefSurfaceThreshold,
            progressReport: () =>
              activeRouter.progressReport({
                userId,
                scopes: ['*'],
                commitSince: true,
                timeZone: currentCfg?.briefings?.timezone || currentCfg?.calendar?.timezone,
              }),
            calendar: async () =>
              calendarBriefingSection(calSvc, userId, new Date(), {
                timeZone: currentCfg?.briefings?.timezone || currentCfg?.calendar?.timezone,
              }),
            delegatedWork: async () => {
              const section = delegatedWorkReportSection(await delSvc.listDelegations(userId, 20));
              return {
                id: 'delegated-work' as const,
                status: section.status === 'ok' ? ('ok' as const) : ('unavailable' as const),
                headline: section.headline,
                items: section.blockers,
                needsUser: section.nextActions,
              };
            },
            approvals: async () =>
              approvalsBriefingSection(aprSvc.listApprovals(userId, 'pending', 20)),
          }),
      });
    },
  });
}

export function getRouter(): Eluvix {
  ensureSecretaryBackgroundScheduler();
  return activeRouter;
}

export function getConfig(): RouterConfig {
  return activeConfig;
}

export function reloadConfig(): RouterConfig {
  activeConfig = loadConfig();
  activeRouter = new Eluvix(activeConfig);
  return activeConfig;
}

function isValidCliPath(cliPath?: string): boolean {
  if (!cliPath) return true;
  // Disallow shell characters and command injection
  if (/[;&|`$<>\s]/.test(cliPath)) return false;
  // The basename must be an authorized Antigravity CLI binary — the same
  // allowlist router-core's resolveCliExecutable() enforces at spawn time.
  // (S2: the old hardcoded trusted-path list rejected `antigravity` and
  // every non-listed install dir that the spawn gate accepts.)
  if (!ANTIGRAVITY_CLI_BINARIES.includes(path.basename(cliPath))) return false;
  // Explicit paths must not resolve into a denied directory (world-writable
  // scratch, or Eluvix's own config/data/layouts dirs). Follow symlinks when
  // the target exists, so a symlink at an innocent-looking path cannot
  // launder a denied location past this check (S2); fall back to the lexical
  // path when the binary is not installed yet. Existence and executability
  // are deliberately NOT required here: this validator also runs on config
  // load, and a saved config must stay loadable on a machine where the CLI
  // is not installed (yet) — the spawn-time gate fails closed for those.
  if (cliPath.includes('/') || cliPath.includes('\\')) {
    let canonical: string;
    try {
      canonical = fs.realpathSync(path.resolve(cliPath));
    } catch {
      canonical = path.resolve(cliPath);
    }
    for (const dir of getDeniedCliDirs()) {
      const rel = path.relative(dir, canonical);
      if (rel === '' || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))) return false;
    }
  }
  return true;
}

export function validateConfig(config: any): void {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError('Invalid configuration: must be an object');
  }
  if (!Array.isArray(config.upstreams)) {
    throw new ConfigValidationError('Invalid configuration: "upstreams" must be an array');
  }
  // An empty graph is a total routing outage — the router would accept every
  // request and route none of them. Refuse it here so every save path
  // (config POST / Apply-to-router, deployLocal, detect-models) rejects an
  // empty canvas instead of silently wiping the live router to zero
  // upstreams (hunt-2 suspect S-C1; M-C3 fixed only the deployLocal path).
  if (config.upstreams.length === 0) {
    throw new ConfigValidationError('Invalid configuration: "upstreams" must contain at least one upstream');
  }
  if (config.egressPolicy !== undefined && config.egressPolicy !== 'local-only' && config.egressPolicy !== 'allow-egress') {
    throw new ConfigValidationError('Invalid configuration: "egressPolicy" must be "local-only" or "allow-egress"');
  }
  if (config.memory !== undefined) {
    if (!config.memory || typeof config.memory !== 'object') {
      throw new ConfigValidationError('Invalid configuration: "memory" must be an object');
    }
    if (
      config.memory.provider !== undefined &&
      !['builtin', 'openviking', 'mem0', 'graphiti', 'lightrag', 'cognee', 'supermemory', 'claudemem', 'mempalace'].includes(config.memory.provider)
    ) {
      throw new ConfigValidationError('Invalid configuration: "memory.provider" must be "builtin", "openviking", "mem0", "graphiti", "lightrag", "cognee", "supermemory", "claudemem", or "mempalace"');
    }
    if (
      config.memory.cloudMode !== undefined &&
      !['filter', 'strip'].includes(config.memory.cloudMode)
    ) {
      throw new ConfigValidationError('Invalid configuration: "memory.cloudMode" must be "filter" or "strip"');
    }
  }
  if (config.promptGuard !== undefined) {
    if (!config.promptGuard || typeof config.promptGuard !== 'object') {
      throw new ConfigValidationError('Invalid configuration: "promptGuard" must be an object');
    }
    if (
      config.promptGuard.mode !== undefined &&
      config.promptGuard.mode !== 'heuristic'
    ) {
      // Audit M-11: these modes were never implemented; accepting them on
      // save would let an operator believe model-based screening is on.
      throw new ConfigValidationError(
        `Invalid configuration: "promptGuard.mode" ${JSON.stringify(config.promptGuard.mode)} is not supported — the 'classifier' and 'llm-guard' modes were removed (never implemented); use "heuristic" or omit the field`
      );
    }
    if (config.promptGuard.neuralClassifier !== undefined) {
      const nc = config.promptGuard.neuralClassifier;
      if (!nc || typeof nc !== 'object' || Array.isArray(nc)) {
        throw new ConfigValidationError('Invalid configuration: "promptGuard.neuralClassifier" must be an object');
      }
      if (nc.enabled === true && (typeof nc.upstreamId !== 'string' || !nc.upstreamId.trim())) {
        throw new ConfigValidationError(
          'Invalid configuration: "promptGuard.neuralClassifier.upstreamId" must be a non-empty string when enabled'
        );
      }
    }
  }
  if (config.ztAgent !== undefined) {
    if (!config.ztAgent || typeof config.ztAgent !== 'object' || Array.isArray(config.ztAgent)) {
      throw new ConfigValidationError('Invalid configuration: "ztAgent" must be an object');
    }
    if (
      config.ztAgent.mode !== undefined &&
      !['observe', 'inline', 'enforced'].includes(String(config.ztAgent.mode))
    ) {
      throw new ConfigValidationError(
        'Invalid configuration: "ztAgent.mode" must be "observe", "inline", or "enforced"'
      );
    }
  }
  for (const upstream of config.upstreams) {
    const problem = upstreamProblem(upstream);
    if (problem) {
      const hasId = upstream && typeof upstream === 'object' && typeof upstream.id === 'string';
      throw new ConfigValidationError(hasId ? `Invalid upstream ${upstream.id}: ${problem}` : `Invalid upstream: ${problem}`);
    }
  }
}

/**
 * The reason one upstream entry is invalid, or null when it is valid.
 * Shared by validateConfig() (save path) and sanitizeLoadedConfig()
 * (load path) so the two can never drift into different rules.
 */
function upstreamProblem(upstream: any): string | null {
  if (!upstream || typeof upstream !== 'object' || !upstream.id || typeof upstream.id !== 'string') {
    return '"id" string is required';
  }
  if (!upstream.name || typeof upstream.name !== 'string') {
    return '"name" string is required';
  }
  if (!upstream.type || typeof upstream.type !== 'string') {
    return '"type" string is required';
  }
  if (!upstream.endpoint || typeof upstream.endpoint !== 'string') {
    return '"endpoint" string is required';
  }
  if (!Array.isArray(upstream.models)) {
    return '"models" array is required';
  }
  // Restrict cliPath on antigravity
  if (upstream.antigravity?.cliPath && !isValidCliPath(upstream.antigravity.cliPath)) {
    return `unauthorized or unsafe cliPath "${upstream.antigravity.cliPath}"`;
  }
  // Validate harness configuration when type === 'harness'. A missing
  // harness block — or a block without `kind` — is valid: router-core
  // infers the kind from the endpoint scheme at dispatch time
  // (resolveHarnessKind: acp:// → 'acp', cai:// → 'cai', …,
  // otherwise 'trueforge'; discovery resolves the same way). In
  // particular, a harness upstream with an acp:// endpoint and no harness
  // block validates as ACP and must not be silently treated as TrueForge.
  if (upstream.type === 'harness' && upstream.harness?.kind) {
    if (
      ![
        'hermes',
        'trueforge',
        'opencode',
        'acp',
        'openhands',
        'mastra',
        'letta',
        'a2a',
        'swe-agent',
        'cline',
        'plandex',
        'multica',
        'antigravity-sdk',
        'harness2',
        'cai'
      ].includes(upstream.harness.kind)
    ) {
      return `invalid harness.kind "${upstream.harness.kind}"`;
    }
  }
  if (upstream.vllmOffload !== undefined) {
    const off = upstream.vllmOffload;
    if (!off || typeof off !== 'object' || Array.isArray(off)) {
      return '"vllmOffload" must be an object';
    }
    if (off.gpuMemoryUtilization !== undefined) {
      if (
        typeof off.gpuMemoryUtilization !== 'number' ||
        !Number.isFinite(off.gpuMemoryUtilization) ||
        off.gpuMemoryUtilization <= 0 ||
        off.gpuMemoryUtilization > 1
      ) {
        return '"vllmOffload.gpuMemoryUtilization" must be a finite number in (0, 1]';
      }
    }
    if (off.kvOffload !== undefined) {
      if (!off.kvOffload || typeof off.kvOffload !== 'object' || Array.isArray(off.kvOffload)) {
        return '"vllmOffload.kvOffload" must be an object';
      }
      if (
        off.kvOffload.connector !== undefined &&
        !['none', 'OffloadingConnector', 'LMCacheConnectorV1'].includes(off.kvOffload.connector)
      ) {
        return `invalid vllmOffload.kvOffload.connector "${String(off.kvOffload.connector)}"`;
      }
      if (
        off.kvOffload.kvRole !== undefined &&
        !['kv_both', 'kv_producer', 'kv_consumer'].includes(off.kvOffload.kvRole)
      ) {
        return `invalid vllmOffload.kvOffload.kvRole "${String(off.kvOffload.kvRole)}"`;
      }
      const lmcPath = off.kvOffload.lmcache?.localDiskPath;
      if (typeof lmcPath === 'string' && lmcPath.trim()) {
        if (!/^\/[a-zA-Z0-9._\/-]+$/.test(lmcPath.trim()) || lmcPath.split('/').includes('..')) {
          return `unsafe vllmOffload.kvOffload.lmcache.localDiskPath "${lmcPath}"`;
        }
      }
    }
    if (off.weightOffload !== undefined) {
      if (!off.weightOffload || typeof off.weightOffload !== 'object' || Array.isArray(off.weightOffload)) {
        return '"vllmOffload.weightOffload" must be an object';
      }
      if (
        off.weightOffload.mode !== undefined &&
        !['none', 'uva', 'prefetch'].includes(off.weightOffload.mode)
      ) {
        return `invalid vllmOffload.weightOffload.mode "${String(off.weightOffload.mode)}"`;
      }
    }
    if (typeof off.nvramMountPath === 'string' && off.nvramMountPath.trim()) {
      if (!/^\/[a-zA-Z0-9._\/-]+$/.test(off.nvramMountPath.trim()) || off.nvramMountPath.split('/').includes('..')) {
        return `unsafe vllmOffload.nvramMountPath "${off.nvramMountPath}"`;
      }
    }
  }
  if (upstream.type === 'eluvix' || upstream.eluvixPeer !== undefined) {
    // Audit H6: peer endpoints must be https (http only to loopback).
    const endpointProblem = eluvixPeerEndpointProblem(upstream.endpoint);
    if (endpointProblem) return endpointProblem;
  }
  if (upstream.eluvixPeer !== undefined) {
    const peer = upstream.eluvixPeer;
    if (!peer || typeof peer !== 'object' || Array.isArray(peer)) {
      return '"eluvixPeer" must be an object';
    }
    // Audit L3: reject unknown fields instead of silently carrying them.
    const allowedPeerFields = new Set([
      'authMode', 'tlsFingerprintSha256', 'caCertPem', 'allowSelfSignedLan',
      'sovereignLocal', 'excludeVirtualAliases', 'remoteInstanceLabel', 'forwardModalities',
    ]);
    for (const key of Object.keys(peer)) {
      if (!allowedPeerFields.has(key)) return `unknown eluvixPeer field "${key}"`;
    }
    if (peer.authMode === 'admin-password') {
      return 'eluvixPeer.authMode "admin-password" was removed; use a scoped elx_ API key (authMode "api-key")';
    }
    if (
      peer.authMode !== undefined &&
      !['api-key', 'desktop-token'].includes(peer.authMode)
    ) {
      return `invalid eluvixPeer.authMode "${String(peer.authMode)}"`;
    }
    if (
      typeof peer.tlsFingerprintSha256 === 'string' &&
      peer.tlsFingerprintSha256.trim().length > 0 &&
      !normalizeSha256Fingerprint(peer.tlsFingerprintSha256)
    ) {
      return `invalid eluvixPeer.tlsFingerprintSha256 "${peer.tlsFingerprintSha256}" (expected 64-hex SHA-256 fingerprint)`;
    }
    if (peer.tlsFingerprintSha256 !== undefined && typeof peer.tlsFingerprintSha256 !== 'string') {
      return '"eluvixPeer.tlsFingerprintSha256" must be a string';
    }
    if (peer.caCertPem !== undefined) {
      if (
        typeof peer.caCertPem !== 'string' ||
        peer.caCertPem.length > 16384 ||
        (peer.caCertPem.trim() &&
          (!peer.caCertPem.includes('BEGIN CERTIFICATE') || peer.caCertPem.includes('PRIVATE KEY')))
      ) {
        return '"eluvixPeer.caCertPem" must be a PEM certificate (max 16 KiB, no private key)';
      }
    }
    for (const flag of ['allowSelfSignedLan', 'sovereignLocal', 'excludeVirtualAliases'] as const) {
      if (peer[flag] !== undefined && typeof peer[flag] !== 'boolean') {
        return `"eluvixPeer.${flag}" must be a boolean`;
      }
    }
    if (
      peer.remoteInstanceLabel !== undefined &&
      (typeof peer.remoteInstanceLabel !== 'string' || peer.remoteInstanceLabel.length > 128)
    ) {
      return '"eluvixPeer.remoteInstanceLabel" must be a string of at most 128 characters';
    }
    if (peer.forwardModalities !== undefined) {
      const fm = peer.forwardModalities;
      if (!fm || typeof fm !== 'object' || Array.isArray(fm)) {
        return '"eluvixPeer.forwardModalities" must be an object';
      }
      for (const [key, value] of Object.entries(fm)) {
        if (!['chat', 'embeddings', 'audio', 'images', 'rerank'].includes(key) || typeof value !== 'boolean') {
          return `invalid eluvixPeer.forwardModalities entry "${key}"`;
        }
      }
    }
    // Audit C1: self-signed LAN trust requires a pin or CA.
    if (
      peer.allowSelfSignedLan === true &&
      !normalizeSha256Fingerprint(peer.tlsFingerprintSha256) &&
      !(typeof peer.caCertPem === 'string' && peer.caCertPem.trim())
    ) {
      return '"eluvixPeer.allowSelfSignedLan" requires tlsFingerprintSha256 or caCertPem (arbitrary LAN certificates are never trusted)';
    }
  }
  return null;
}

/**
 * API-facing shape of the router config (audit M-29): upstream API keys
 * are replaced by boolean `apiKeyConfigured` flags so GET /api/v1/config
 * never returns a stored credential. getConfig() above stays intact for
 * server-side use. Clients that round-trip the redacted shape through
 * saveConfig() keep their stored keys — see preserveStoredApiKeys().
 */
export function redactConfigForApi(config: RouterConfig): any {
  const clone = JSON.parse(JSON.stringify(config));
  if (Array.isArray(clone.upstreams)) {
    clone.upstreams = clone.upstreams.map((upstream: any) => {
      if (!upstream || typeof upstream !== 'object') return upstream;
      const { apiKey, ...rest } = upstream;
      return { ...rest, apiKeyConfigured: typeof apiKey === 'string' && apiKey.length > 0 };
    });
  }
  // The memory section carries a provider credential too (mem0 /
  // OpenViking Authorization tokens, claude-mem X-Claude-Mem-Token) — same treatment.
  if (clone.memory && typeof clone.memory === 'object' && 'apiKey' in clone.memory) {
    const { apiKey, ...rest } = clone.memory;
    clone.memory = { ...rest, apiKeyConfigured: typeof apiKey === 'string' && apiKey.length > 0 };
  }
  if (
    clone.integrations?.paperclip &&
    typeof clone.integrations.paperclip === 'object' &&
    'hmacSecret' in clone.integrations.paperclip
  ) {
    const { hmacSecret, ...rest } = clone.integrations.paperclip;
    const configured = typeof hmacSecret === 'string' && hmacSecret.trim().length > 0;
    const isRef = configured && isSecretReference(hmacSecret.trim());
    clone.integrations.paperclip = {
      ...rest,
      ...(isRef ? { hmacSecret: hmacSecret.trim() } : {}),
      hmacSecretConfigured: configured,
      hmacSigningConfigured: configured,
    };
  }
  // Hunt-3 C-M5: the observability section carries live credentials too —
  // langfuseSecretKey is the Basic-auth password for Langfuse export and
  // headers.Authorization is a bearer token. Both reached operator and
  // readonly sessions via GET /api/v1/config before this redaction.
  if (clone.observability && typeof clone.observability === 'object') {
    const obs: any = clone.observability;
    if ('langfuseSecretKey' in obs) {
      const { langfuseSecretKey, ...rest } = obs;
      clone.observability = {
        ...rest,
        langfuseSecretKeyConfigured:
          typeof langfuseSecretKey === 'string' && langfuseSecretKey.length > 0,
      };
    }
    if (obs.headers && typeof obs.headers === 'object') {
      const headers: Record<string, string> = { ...obs.headers };
      // Authorization (any casing) is a credential; other headers (tenant
      // ids, trace labels) are display-safe.
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') {
          delete headers[name];
        }
      }
      clone.observability = {
        ...clone.observability,
        headers,
        ...(Object.keys(obs.headers).some((n) => n.toLowerCase() === 'authorization')
          ? { authorizationHeaderConfigured: true }
          : {}),
      };
    }
  }
  // ZTAgent section carries sidecar/OPA credentials and the containment
  // webhook secret/URL (audits H8/S6): same redaction as the dedicated
  // /api/v1/ztagent route, so GET /api/v1/config cannot leak them to
  // operator/readonly sessions.
  // Connector credentials (personas Phase 1): Paperclip API key and
  // GitHub token — SecretRef pointers stay visible, literals never do.
  if (clone.connectors && typeof clone.connectors === 'object') {
    const redactSecretField = (obj: any, field: string, flag: string) => {
      if (!obj || typeof obj !== 'object' || !(field in obj)) return;
      const value = obj[field];
      const configured = typeof value === 'string' && value.trim().length > 0;
      const isRef = configured && isSecretReference(value.trim());
      const { [field]: _dropped, ...rest } = obj;
      return { ...rest, ...(isRef ? { [field]: value.trim() } : {}), [flag]: configured };
    };
    if (clone.connectors.paperclip) {
      clone.connectors.paperclip =
        redactSecretField(clone.connectors.paperclip, 'apiKey', 'apiKeyConfigured') ??
        clone.connectors.paperclip;
    }
    if (clone.connectors.github) {
      clone.connectors.github =
        redactSecretField(clone.connectors.github, 'token', 'tokenConfigured') ??
        clone.connectors.github;
    }
    for (const name of ['fitdjinn', 'boltbooks', 'bokbot', 'ironcladgrants', 'openproject']) {
      if (clone.connectors[name]) {
        clone.connectors[name] =
          redactSecretField(clone.connectors[name], 'apiKey', 'apiKeyConfigured') ??
          clone.connectors[name];
      }
    }
  }
  // Delegation Multica token + briefing webhook secret/URL (Phases 2/4).
  const redactField = (obj: any, field: string, flag: string) => {
    if (!obj || typeof obj !== 'object' || !(field in obj)) return obj;
    const value = obj[field];
    const configured = typeof value === 'string' && value.trim().length > 0;
    const isRef = configured && isSecretReference(value.trim());
    const { [field]: _dropped, ...rest } = obj;
    return { ...rest, ...(isRef ? { [field]: value.trim() } : {}), [flag]: configured };
  };
  if (clone.delegation?.multica) {
    clone.delegation.multica = redactField(clone.delegation.multica, 'token', 'tokenConfigured');
    clone.delegation.multica = redactField(clone.delegation.multica, 'apiKey', 'apiKeyConfigured');
  }
  if (clone.briefings) {
    clone.briefings = redactField(clone.briefings, 'webhookSecret', 'webhookSecretConfigured');
    clone.briefings = redactField(clone.briefings, 'webhookUrl', 'webhookUrlConfigured');
  }
  if (clone.ztAgent && typeof clone.ztAgent === 'object') {
    clone.ztAgent = redactZtAgentConfigForApi(clone.ztAgent);
  }
  // H1: sandbox sidecar token is server-side only; never in config API
  // responses or layout/config exports derived from them.
  if (clone.approvals?.github) {
    clone.approvals.github = redactField(clone.approvals.github, 'token', 'tokenConfigured');
  }
  if (clone.sandbox && typeof clone.sandbox === 'object' && 'authToken' in clone.sandbox) {
    const { authToken, ...rest } = clone.sandbox;
    clone.sandbox = {
      ...rest,
      authTokenConfigured: typeof authToken === 'string' && authToken.length > 0,
    };
  }
  return clone;
}

/**
 * saveConfig companion to redactConfigForApi: an incoming upstream whose
 * apiKey is missing, empty, or not a string (e.g. the redacted boolean
 * shape posted back by an editor) inherits the stored key for the same
 * upstream id. Trade-off, flagged in the remediation PR: a key can no
 * longer be *cleared* by emptying the field in the UI — overwrite it with
 * a new key, or edit config.json directly to remove it.
 */
function preserveStoredApiKeys(newConfig: RouterConfig): void {
  // ZTAgent secrets (audits H8/M10/S6): redactConfigForApi and the
  // layout compiler strip sidecar/OPA keys and the containment webhook
  // secret/URL, so a round-tripped config must inherit the stored
  // values instead of silently dropping them. Runs before the
  // upstreams early-return below so it applies to partial configs too.
  const incomingZt = (newConfig as any).ztAgent;
  const storedZt = (activeConfig as any).ztAgent;
  if (incomingZt && typeof incomingZt === 'object' && storedZt && typeof storedZt === 'object') {
    const preserveField = (incoming: any, stored: any, field: string) => {
      if (!incoming || typeof incoming !== 'object') return;
      if (typeof incoming[field] !== 'string' || incoming[field].length === 0) {
        if (stored && typeof stored[field] === 'string' && stored[field]) {
          incoming[field] = stored[field];
        } else if (field in incoming) {
          delete incoming[field];
        }
      }
    };
    if (incomingZt.sidecar && typeof incomingZt.sidecar === 'object') {
      preserveField(incomingZt.sidecar, storedZt.sidecar, 'apiKey');
      delete incomingZt.sidecar.apiKeyConfigured;
    }
    if (incomingZt.opa && typeof incomingZt.opa === 'object') {
      preserveField(incomingZt.opa, storedZt.opa, 'apiKey');
      delete incomingZt.opa.apiKeyConfigured;
    }
    if (incomingZt.containment && typeof incomingZt.containment === 'object') {
      preserveField(incomingZt.containment, storedZt.containment, 'webhookUrl');
      preserveField(incomingZt.containment, storedZt.containment, 'webhookSecret');
      delete incomingZt.containment.webhookConfigured;
      delete incomingZt.containment.webhookSecretConfigured;
    }
  }
  if (!Array.isArray((newConfig as any).upstreams) || !Array.isArray((activeConfig as any).upstreams)) {
    return;
  }
  const storedById = new Map<string, string>();
  for (const upstream of (activeConfig as any).upstreams) {
    if (upstream && typeof upstream.id === 'string' && typeof upstream.apiKey === 'string' && upstream.apiKey) {
      storedById.set(upstream.id, upstream.apiKey);
    }
  }
  for (const upstream of (newConfig as any).upstreams) {
    if (!upstream || typeof upstream.id !== 'string') continue;
    if (typeof upstream.apiKey !== 'string' || upstream.apiKey.length === 0) {
      const stored = storedById.get(upstream.id);
      if (stored) upstream.apiKey = stored;
      else if ('apiKey' in upstream) delete upstream.apiKey;
    }
  }
  const incomingMemory = (newConfig as any).memory;
  const storedMemory = (activeConfig as any).memory;
  if (incomingMemory && typeof incomingMemory === 'object') {
    if (typeof incomingMemory.apiKey !== 'string' || incomingMemory.apiKey.length === 0) {
      if (storedMemory && typeof storedMemory.apiKey === 'string' && storedMemory.apiKey) {
        incomingMemory.apiKey = storedMemory.apiKey;
      } else if ('apiKey' in incomingMemory) {
        delete incomingMemory.apiKey;
      }
    }
  }
  const incomingPc = (newConfig as any).integrations?.paperclip;
  const storedPc = (activeConfig as any).integrations?.paperclip;
  if (incomingPc && typeof incomingPc === 'object') {
    if (typeof incomingPc.hmacSecret !== 'string' || incomingPc.hmacSecret.trim().length === 0) {
      if (storedPc && typeof storedPc.hmacSecret === 'string' && storedPc.hmacSecret.trim()) {
        incomingPc.hmacSecret = storedPc.hmacSecret;
      } else if ('hmacSecret' in incomingPc) {
        delete incomingPc.hmacSecret;
      }
    }
  }
  const incomingConn = (newConfig as any).connectors;
  const storedConn = (activeConfig as any).connectors;
  if (incomingConn && typeof incomingConn === 'object' && storedConn && typeof storedConn === 'object') {
    const preserveConn = (incoming: any, stored: any, field: string, flag: string) => {
      if (!incoming || typeof incoming !== 'object') return;
      if (typeof incoming[field] !== 'string' || incoming[field].trim().length === 0) {
        if (stored && typeof stored[field] === 'string' && stored[field].trim()) {
          incoming[field] = stored[field];
        } else if (field in incoming) {
          delete incoming[field];
        }
      }
      delete incoming[flag];
    };
    preserveConn(incomingConn.paperclip, storedConn.paperclip, 'apiKey', 'apiKeyConfigured');
    preserveConn(incomingConn.github, storedConn.github, 'token', 'tokenConfigured');
    for (const name of ['fitdjinn', 'boltbooks', 'bokbot', 'ironcladgrants', 'openproject']) {
      preserveConn(incomingConn[name], storedConn[name], 'apiKey', 'apiKeyConfigured');
    }
  }
  // Hunt-3 C-M5 companion: redactConfigForApi strips the observability
  // secrets, so a redacted config posted back must inherit the stored
  // values — otherwise the first editor save after the redaction would
  // silently drop the Langfuse secret and the Authorization header.
  const preserveExtra = (incoming: any, stored: any, field: string, flag: string) => {
    if (!incoming || typeof incoming !== 'object') return;
    if (typeof incoming[field] !== 'string' || incoming[field].trim().length === 0) {
      if (stored && typeof stored[field] === 'string' && stored[field].trim()) {
        incoming[field] = stored[field];
      } else if (field in incoming) {
        delete incoming[field];
      }
    }
    delete incoming[flag];
  };
  preserveExtra((newConfig as any).delegation?.multica, (activeConfig as any).delegation?.multica, 'token', 'tokenConfigured');
  preserveExtra((newConfig as any).delegation?.multica, (activeConfig as any).delegation?.multica, 'apiKey', 'apiKeyConfigured');
  preserveExtra((newConfig as any).briefings, (activeConfig as any).briefings, 'webhookSecret', 'webhookSecretConfigured');
  preserveExtra((newConfig as any).briefings, (activeConfig as any).briefings, 'webhookUrl', 'webhookUrlConfigured');
  preserveExtra((newConfig as any).approvals?.github, (activeConfig as any).approvals?.github, 'token', 'tokenConfigured');
  preserveExtra((newConfig as any).sandbox, (activeConfig as any).sandbox, 'authToken', 'authTokenConfigured');
  const incomingObs = (newConfig as any).observability;
  const storedObs = (activeConfig as any).observability;
  if (incomingObs && typeof incomingObs === 'object' && storedObs && typeof storedObs === 'object') {
    if (typeof incomingObs.langfuseSecretKey !== 'string' || incomingObs.langfuseSecretKey.length === 0) {
      if (typeof storedObs.langfuseSecretKey === 'string' && storedObs.langfuseSecretKey) {
        incomingObs.langfuseSecretKey = storedObs.langfuseSecretKey;
      } else if ('langfuseSecretKey' in incomingObs) {
        delete incomingObs.langfuseSecretKey;
      }
    }
    if (incomingObs.headers && typeof incomingObs.headers === 'object') {
      const storedHeaders = storedObs.headers;
      if (storedHeaders && typeof storedHeaders === 'object') {
        for (const name of Object.keys(storedHeaders)) {
          if (name.toLowerCase() === 'authorization') {
            const hasAuth = Object.keys(incomingObs.headers).some((n) => n.toLowerCase() === 'authorization');
            if (!hasAuth) incomingObs.headers[name] = storedHeaders[name];
          }
        }
      }
    }
  }
}

export function saveConfig(newConfig: RouterConfig): RouterConfig {
  // Two redacted shapes can round-trip back here and both must keep the
  // stored key: new main's '[REDACTED]' sentinel (emitted by the old
  // config-route redaction) and T4's apiKeyConfigured flag shape (no
  // apiKey field at all). Normalize the sentinel to "absent" first so
  // preserveStoredApiKeys restores the stored key either way — without
  // this, the literal '[REDACTED]' would be persisted as the API key.
  for (const u of (newConfig as any).upstreams ?? []) {
    if (u && u.apiKey === '[REDACTED]') delete u.apiKey;
  }
  if ((newConfig as any).memory?.apiKey === '[REDACTED]') {
    delete (newConfig as any).memory.apiKey;
  }
  if ((newConfig as any).integrations?.paperclip?.hmacSecret === '[REDACTED]') {
    delete (newConfig as any).integrations.paperclip.hmacSecret;
  }
  if ((newConfig as any).connectors?.paperclip?.apiKey === '[REDACTED]') {
    delete (newConfig as any).connectors.paperclip.apiKey;
  }
  if ((newConfig as any).connectors?.github?.token === '[REDACTED]') {
    delete (newConfig as any).connectors.github.token;
  }
  for (const name of ['fitdjinn', 'boltbooks', 'bokbot', 'ironcladgrants', 'openproject']) {
    if ((newConfig as any).connectors?.[name]?.apiKey === '[REDACTED]') {
      delete (newConfig as any).connectors[name].apiKey;
    }
  }
  for (const [obj, field] of [
    [(newConfig as any).delegation?.multica, 'token'],
    [(newConfig as any).delegation?.multica, 'apiKey'],
    [(newConfig as any).briefings, 'webhookSecret'],
    [(newConfig as any).briefings, 'webhookUrl'],
  ] as const) {
    if (obj && obj[field] === '[REDACTED]') delete obj[field];
  }
  preserveStoredApiKeys(newConfig);
  validateConfig(newConfig);
  // Hunt-3 C-L4: construct the new router BEFORE swapping it in — the old
  // order assigned activeConfig first, so a constructor throw left the
  // config and the router inconsistent. And a persistence failure used to
  // be swallowed (console.error only) while saveConfig returned the new
  // config, so memory and disk silently diverged until a restart reverted
  // the change. Both now fail loudly: the throw propagates to the caller.
  const nextRouter = new Eluvix(newConfig);
  activeConfig = newConfig;
  activeRouter = nextRouter;
  const configFile = getConfigPath();
  atomicWriteFile(configFile, JSON.stringify(activeConfig, null, 2));
  return activeConfig;
}

import { EluvixProviderAgent, getProviderSettings } from '@eluvixos/router-core';

export function getProviderAgent(): EluvixProviderAgent {
  if (!activeProviderAgent) {
    activeProviderAgent = new EluvixProviderAgent();
    const settings = getProviderSettings();
    if (settings && settings.enabled === 1) {
      activeProviderAgent.start().catch((err) => {
        console.warn('[Provider Agent Auto-Start]', err.message);
      });
    }
  }
  return activeProviderAgent;
}
