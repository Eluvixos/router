import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { resolveCliExecutable, resolveGitExecutable, CAI_CLI_BINARIES } from '../cli-exec.js';
import { isLoopbackOrLanEndpoint } from '../cost.js';
import { getDb, upsertHarnessSession } from '../db.js';
import { resolveBearerToken } from '../auth.js';
import { resolveUpstreamSecret } from '../secrets.js';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';
import { getAppPaths } from '../paths.js';
import { inspectHarnessObservation, computeHarnessKvPrefixHash } from './deep-guard.js';
import { buildHarnessPrompt, messageText } from './prompt.js';
import { buildChildEnv } from './env.js';
import { defaultEluvixMcpStdioPath } from './antigravity-sdk.js';
import type {
  CaiHarnessConfig,
  HarnessApprovalPolicy,
  HarnessMcpServerConfig
} from './types.js';

/**
 * CrewsAIdarr harness adapter (`HarnessKind 'cai'`, Phase 4 of the
 * Eluvix + CrewAI + CrewsAIdarr plan — harness shape 3, the real
 * forwarder replacing the deleted simulated aider harness).
 *
 * Eluvix drives the operator-installed `cai` CLI (CrewsAIdarr, the
 * aider fork; `pip install crewsaidarr` — Eluvix never bundles it) as
 * a one-shot batch agent in a real git repo:
 *
 *   cai --message <task> --yes --no-check-update --no-auto-commits
 *
 * One task per spawn, argv arrays only (never a shell), cwd validated
 * to the canonical target repo. The run's model calls flow back
 * through this gateway: the child env is `buildChildEnv` plus exactly
 * `OPENAI_API_BASE` (the gateway) and one scoped `elx_` key, injected
 * into the direct child's environment only (see the OPENAI_API_KEY
 * denylist entry in env.ts). Ambient `OPENAI_*` / `CREWSAIDARR_*`
 * variables are stripped, so neither the router's environment nor a
 * repo `.env` (which cai itself refuses for credential names) can
 * redirect the run.
 *
 * The git diff is the source of truth. cai's exit code is NOT a
 * pass/fail signal — a dead gateway retries for ~72s and then exits
 * 0 with no edits — so the adapter snapshots `git status` before and
 * after, captures the real diff, and reports per-file results. It
 * applies nothing and commits nothing (`--no-auto-commits`): a human
 * reviews the working tree before anything lands. Exit 0 with an
 * empty diff is reported as no-edits, never as success-with-edits.
 *
 * Approvals (gate G8): `--yes` pre-approves file tools only (cai's
 * `--yes` explicitly excludes CLI commands). Shell is denied unless
 * `harness.cai.allowShell` is set, which maps to
 * `--yes-always-commands` — `--yolo` is never emitted and is rejected
 * in operator-supplied args. `orchestrate`/`delegate` are stripped
 * from `autoApproveTools` unless `allowOrchestrate` is set; cai has
 * no argv switch to disable those tools, so that strip is
 * policy-layer enforcement and the live runbook verifies the denial
 * behaviour. `read-only` maps to `--dry-run`; `auto-deny` withholds
 * `--yes` so every confirmation is denied headlessly.
 *
 * Usage is measured, never fabricated: after the run, prompt/
 * completion tokens and cost are summed from `request_logs` for the
 * scoped key's owner over the run window (the nested gateway calls
 * are logged under that owner). There is no per-key column in
 * request_logs, so the join is owner+window and includes any other
 * traffic by the same owner in the window — the completion text says
 * so. When nothing matches, usage is reported as unmeasured (zeros),
 * not estimated from character counts.
 *
 * Loop budget (gate G9): `x-eluvix-hops` is never forwarded into the
 * child's gateway calls — ELUVIX_HOPS is deleted from the child env
 * and cai's own calls start a fresh hop count at the gateway. A
 * driven run that calls `eluvix_route_chat` over MCP is still bounded
 * by the MCP hop guard.
 *
 * Sessions are repo-bound: the working tree (repo + branch +
 * worktree) is the continuity state across one-shot spawns, history
 * is folded into each prompt, and the harness_sessions record carries
 * the canonical repo root as its endpoint. There is no in-memory
 * session Map.
 */

/** Default gateway base URL (dual-protocol demuxer; :3580 is redirect-only). */
export const CAI_DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3588/api/v1';
/** Default model: the Phase 1 gateway recipe (gateway picks the concrete model). */
export const CAI_DEFAULT_MODEL = 'openai/auto';
/** Default batch-tier dispatch timeout (15m). */
export const CAI_DEFAULT_TIMEOUT_MS = 900_000;
export const CAI_MIN_TIMEOUT_MS = 60_000;
export const CAI_MAX_TIMEOUT_MS = 3_600_000;
/** Grace period between SIGTERM and SIGKILL when cleaning up the child. */
const CAI_KILL_GRACE_MS = 2000;
/** Only the tail of the child's stderr is retained for diagnostics. */
const CAI_STDERR_TAIL_BYTES = 8192;
/** Cap on the child's stdout (transcripts can be long). Copy of Multica's 8 MiB. */
const CAI_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
/** Prompt cap: argv has a per-argument size limit (128 KiB on Linux). */
const CAI_PROMPT_MAX_CHARS = 100_000;
/** Cap on diff text embedded in the completion. */
const CAI_DIFF_MAX_CHARS = 200_000;
/** Tools stripped from autoApproveTools unless explicitly allowed (G8). */
export const CAI_NEVER_AUTO_APPROVE_TOOLS: readonly string[] = ['orchestrate', 'delegate'];

export interface CaiResolvedConfig {
  repoPath: string;
  model: string;
  gatewayUrl: string;
  timeoutMs: number;
  allowShell: boolean;
  allowOrchestrate: boolean;
  mcpEnabled: boolean;
  mcpStdioPath?: string;
  command: string | string[];
  args: string[];
  approvals: HarnessApprovalPolicy;
  autoApproveTools: string[];
  sessionMode: string;
  architectModel?: string;
  editorModel?: string;
  editFormat?: string;
  repoMapTokens?: number;
  mcpServers: HarnessMcpServerConfig[];
  cai: CaiHarnessConfig;
}

export interface CaiRepoInfo {
  /** Canonical (realpath) git work-tree root. */
  root: string;
  /** Canonical directory the child runs in (root or a subdirectory). */
  cwd: string;
  /** Current branch name, or null when detached/unreadable. */
  branch: string | null;
}

/**
 * Resolve the cai dispatch config for an upstream. The gateway URL is
 * validated with the SSRF guard (loopback/LAN carve-out) BEFORE it is
 * handed to the child: a malicious config value would otherwise make
 * cai — holding the scoped key — call an arbitrary internal address.
 */
export async function resolveCaiConfig(
  upstream: UpstreamConfig,
  scope?: RequestScope
): Promise<CaiResolvedConfig> {
  const harnessCfg = upstream.harness || { kind: 'cai' as const };
  const cc: CaiHarnessConfig = harnessCfg.cai || {};
  const repoPath = (cc.repoPath || harnessCfg.cwd || '').trim();
  if (!repoPath) {
    throw new Error(
      'cai harness requires a target repo: set harness.cai.repoPath (or harness.cwd). ' +
        'Dispatch refuses to inherit the router process cwd.'
    );
  }
  const endpoint = (upstream.endpoint || '').trim();
  const gatewayUrl = (
    cc.gatewayUrl ||
    (/^https?:\/\//i.test(endpoint) ? endpoint : CAI_DEFAULT_GATEWAY_URL)
  ).trim();
  const check = await validateUpstreamHttpEndpoint(gatewayUrl, { allowLoopbackAndLan: true });
  if (!check.ok) {
    throw new Error(
      `cai gateway URL rejected by the SSRF guard: ${check.reason || 'invalid endpoint'}`
    );
  }
  const timeoutMs = cc.timeoutMs ?? CAI_DEFAULT_TIMEOUT_MS;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs < CAI_MIN_TIMEOUT_MS ||
    timeoutMs > CAI_MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `cai timeoutMs must be in ${CAI_MIN_TIMEOUT_MS}–${CAI_MAX_TIMEOUT_MS} ` +
        `(batch tier, default ${CAI_DEFAULT_TIMEOUT_MS}), got ${JSON.stringify(cc.timeoutMs)}`
    );
  }
  return {
    repoPath,
    model: (cc.model || CAI_DEFAULT_MODEL).trim() || CAI_DEFAULT_MODEL,
    gatewayUrl,
    timeoutMs,
    allowShell: cc.allowShell === true,
    allowOrchestrate: cc.allowOrchestrate === true,
    mcpEnabled: cc.mcpEnabled === true,
    mcpStdioPath: cc.mcpStdioPath,
    command: harnessCfg.command || 'cai',
    args: Array.isArray(harnessCfg.args) ? harnessCfg.args : [],
    approvals:
      harnessCfg.approvals || harnessCfg.approvalPolicy || 'auto-approve-readonly',
    autoApproveTools: Array.isArray(harnessCfg.autoApproveTools)
      ? harnessCfg.autoApproveTools
      : [],
    sessionMode:
      harnessCfg.sessionMode || (scope?.sessionId ? 'per-eluvix-session' : 'per-request'),
    architectModel: harnessCfg.architectModel,
    editorModel: harnessCfg.editorModel,
    editFormat: harnessCfg.editFormat,
    repoMapTokens: harnessCfg.repoMapTokens,
    mcpServers: Array.isArray(harnessCfg.mcpServers) ? harnessCfg.mcpServers : [],
    cai: cc
  };
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** Read the current branch from a `.git` dir/file without spawning git. */
function readGitBranch(gitPath: string): string | null {
  try {
    let gitDir = gitPath;
    // gitPath is a canonicalised repo ancestor + '.git' (validateCaiRepo);
    // operator-configured repo, not request input.
    // codeql[js/path-injection]
    const stat = fs.statSync(gitPath);
    if (stat.isFile()) {
      // Linked worktree: `.git` is a file containing `gitdir: <path>`.
      // codeql[js/path-injection]
      const content = fs.readFileSync(gitPath, 'utf8').trim();
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match) return null;
      gitDir = path.resolve(path.dirname(gitPath), match[1].trim());
    }
    // codeql[js/path-injection]
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    return ref ? ref[1] : null;
  } catch {
    return null;
  }
}

/**
 * Validate + canonicalise the target repo. The configured path is
 * resolved through realpath (symlinks followed), must exist, must be
 * inside a git work tree, and must not be Eluvix's own config/data
 * directory (a driven run with file tools auto-approved must not edit
 * the router's keys/config). The child runs in the canonical path, so
 * a symlinked alias and the real path are the same repo — facts and
 * edits cannot scatter into a second store.
 */
export function validateCaiRepo(repoPath: string): CaiRepoInfo {
  const raw = (repoPath || '').trim();
  if (!raw) {
    throw new Error('cai harness requires a target repo path');
  }
  const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  let canonical: string;
  try {
    canonical = fs.realpathSync(path.resolve(expanded));
  } catch {
    throw new Error(`cai target repo does not exist: ${raw}`);
  }
  let stat: fs.Stats;
  try {
    // canonical is the realpath of the operator-configured repo path;
    // state-dir denial + git-work-tree checks follow before any use.
    // codeql[js/path-injection]
    stat = fs.statSync(canonical);
  } catch {
    throw new Error(`cai target repo does not exist: ${raw}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`cai target repo is not a directory: ${raw}`);
  }
  const { configDir, dataDir, layoutsDir } = getAppPaths('eluvix');
  for (const denied of [configDir, dataDir, layoutsDir]) {
    let deniedCanonical = denied;
    try {
      deniedCanonical = fs.realpathSync(denied);
    } catch {}
    if (isInsideDir(canonical, deniedCanonical)) {
      throw new Error(
        `cai target repo resolves into Eluvix's own state directory (${deniedCanonical}); refusing`
      );
    }
  }
  // Walk up to the work-tree root (first ancestor containing `.git`).
  let dir = canonical;
  for (;;) {
    const gitPath = path.join(dir, '.git');
    // codeql[js/path-injection]
    if (fs.existsSync(gitPath)) {
      return { root: dir, cwd: canonical, branch: readGitBranch(gitPath) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `cai target repo is not inside a git work tree: ${raw} ` +
      '(the git diff is the run result, so a repo is required)'
  );
}

export interface CaiGatewayKey {
  key: string;
  /** Owner userId of the scoped key (cost/memory partition, gate G10). */
  userId: string;
  keyId?: string;
  scopes: string[];
}

/**
 * Resolve the scoped gateway key from `upstream.apiKey` (literal or
 * SecretRef). Per-agent isolation (gate G10): the key must be a real
 * `elx_` key known to this gateway, chat-scoped, with a distinct
 * owner — the admin password and unknown keys are refused, because
 * caps, memory, and cost attribution are enforced per key owner and
 * an unowned key cannot be attributed. Use a chat-scoped,
 * spend-capped, revocable key minted for this harness.
 */
export async function resolveCaiGatewayKey(
  upstream: UpstreamConfig
): Promise<CaiGatewayKey> {
  const resolved = await resolveUpstreamSecret(upstream.apiKey);
  const key = (resolved || '').trim();
  if (!key) {
    throw new Error(
      'cai harness requires a scoped elx_ key in the upstream apiKey ' +
        '(literal or SecretRef); anonymous dispatch is refused'
    );
  }
  if (!key.startsWith('elx_')) {
    throw new Error(
      'cai harness expects a scoped Eluvix API key (elx_…); the configured ' +
        'credential does not look like one. Provider keys must never be ' +
        'handed to a driven run — model calls flow through the gateway.'
    );
  }
  const identity = resolveBearerToken(key, undefined, 'eluvix', {
    requiredScope: 'chat',
    enforceRateLimit: false
  });
  if (!identity.valid || identity.isAdmin) {
    throw new Error(
      `cai gateway key refused (${identity.reason || 'invalid-key'}): mint a ` +
        'chat-scoped, spend-capped elx_ key for this harness with its own owner userId'
    );
  }
  return {
    key,
    userId: identity.userId,
    keyId: identity.keyId,
    scopes: identity.scopes || []
  };
}

/**
 * Effective auto-approve allowlist for a driven run: `orchestrate`
 * and `delegate` are stripped unless the operator explicitly allowed
 * them (gate G8). Returns the filtered list plus what was stripped,
 * for the run report.
 */
export function filterCaiAutoApproveTools(
  autoApproveTools: readonly string[],
  allowOrchestrate: boolean
): { effective: string[]; stripped: string[] } {
  const effective: string[] = [];
  const stripped: string[] = [];
  for (const tool of autoApproveTools) {
    if (!allowOrchestrate && CAI_NEVER_AUTO_APPROVE_TOOLS.includes(tool)) {
      stripped.push(tool);
    } else if (!effective.includes(tool)) {
      effective.push(tool);
    }
  }
  return { effective, stripped };
}

/**
 * Operator-supplied extra args are scanned before they can reach
 * argv: approval/credential/config flags that would defeat the
 * forwarder's posture are refused outright rather than silently
 * dropped, so a misconfiguration is loud.
 */
const CAI_FORBIDDEN_ARG_FLAGS: readonly string[] = [
  '--yolo',
  '--auto-commits',
  '--message',
  '--message-file',
  '-f',
  '--openai-api-key',
  '--anthropic-api-key',
  '--api-key',
  '--set-env',
  '--config',
  '--env-file'
];

export function assertCaiExtraArgsSafe(args: readonly string[], allowShell: boolean): void {
  for (const arg of args) {
    const flag = String(arg).split('=')[0];
    if (CAI_FORBIDDEN_ARG_FLAGS.includes(flag)) {
      throw new Error(
        `cai harness refuses operator arg ${flag}: approvals, credentials, ` +
          'and config are owned by the forwarder, not by extra args'
      );
    }
    if (flag === '--yes-always-commands' && !allowShell) {
      throw new Error(
        'cai harness refuses --yes-always-commands in extra args while ' +
          'harness.cai.allowShell is false; set allowShell explicitly to allow shell'
      );
    }
  }
}

/**
 * Build the cai argv (excluding the binary). Pure and exported so
 * tests can pin the exact construction: one-shot `--message`, file
 * tools via `--yes` (never `--yolo`), shell only via explicit
 * allowShell, auto-commit off, update check off, linear output for
 * capture. The prompt travels as a single argv element — spawn uses
 * shell:false, so prompt text can never become shell syntax.
 */
export function buildCaiArgv(
  cfg: CaiResolvedConfig,
  prompt: string,
  mcpServersFile?: string
): string[] {
  const argv: string[] = ['--message', prompt];

  // Approvals (G8). 'never' is refused before argv is built.
  if (cfg.approvals === 'read-only') {
    argv.push('--dry-run', '--no-suggest-shell-commands');
  } else if (cfg.approvals === 'auto-deny') {
    // No --yes: every confirmation is denied headlessly.
    argv.push('--no-suggest-shell-commands');
  } else if (cfg.allowShell) {
    // Superset of --yes that also approves CLI commands. Explicit
    // operator opt-in only; --yolo is never emitted.
    argv.push('--yes-always-commands');
  } else {
    argv.push('--yes', '--no-suggest-shell-commands');
  }

  argv.push('--no-check-update', '--no-auto-commits', '--linear-output');

  // Model mapping. cai's --architect is a boolean edit-format switch:
  // architectModel becomes --model + --architect, editorModel becomes
  // --editor-model.
  if (cfg.architectModel) {
    argv.push('--model', cfg.architectModel, '--architect');
  } else {
    argv.push('--model', cfg.model);
    if (cfg.editFormat === 'architect') {
      argv.push('--architect');
    } else if (cfg.editFormat) {
      argv.push('--edit-format', cfg.editFormat);
    }
  }
  if (cfg.editorModel) {
    argv.push('--editor-model', cfg.editorModel);
  }
  if (
    cfg.repoMapTokens !== undefined &&
    Number.isFinite(cfg.repoMapTokens) &&
    cfg.repoMapTokens > 0
  ) {
    argv.push('--map-tokens', String(Math.floor(cfg.repoMapTokens)));
  }
  if (mcpServersFile) {
    argv.push('--mcp-servers-files', mcpServersFile);
  }
  return argv;
}

/**
 * Build the child environment: `buildChildEnv` scrub plus exactly
 * `OPENAI_API_BASE` + the one scoped key (gate G5). The key/base are
 * assigned AFTER buildChildEnv returns — both names are on the
 * child-env denylist, so every other spawn site strips them; this is
 * the single intended injection point. Ambient `CREWSAIDARR_*`
 * variables are stripped too: cai's configargparse env prefix would
 * otherwise let the router's environment override forwarder flags
 * (e.g. CREWSAIDARR_YES_ALWAYS_COMMANDS). ELUVIX_HOPS is deleted so
 * the hop budget is never forwarded into the child's gateway calls
 * (gate G9).
 */
export function buildCaiChildEnv(gatewayUrl: string, key: string): Record<string, string> {
  const env = buildChildEnv({ ELUVIX_ORIGIN: 'harness' });
  for (const name of Object.keys(env)) {
    if (name.startsWith('CREWSAIDARR_')) delete env[name];
  }
  delete env.ELUVIX_HOPS;
  env.OPENAI_API_BASE = gatewayUrl;
  env.OPENAI_API_KEY = key;
  return env;
}

export interface CaiRunOutcome {
  stdout: string;
  stderrTail: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdoutExceeded: boolean;
  durationMs: number;
}

/**
 * Spawn cai once and collect the outcome. Non-zero exit is a
 * reportable run outcome, not a dispatch failure — the promise
 * resolves with the outcome (the caller reports exit + diff
 * honestly). Only a client abort rejects. Timeout and abort both
 * SIGTERM first, then SIGKILL after the grace period.
 */
export function runCaiProcess(input: {
  bin: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  clientSignal?: AbortSignal;
}): Promise<CaiRunOutcome> {
  // Spawn-boundary gate, re-checked here so this exported entry point is
  // safe regardless of caller: the binary must resolve through
  // resolveCliExecutable's allowlist (cai binaries; `node` only under the
  // explicit test-agents opt-in), and cwd must canonicalise to an
  // existing directory. Callers already resolved both; re-resolving the
  // canonical paths is idempotent.
  const allowTestAgents = process.env.ELUVIX_ALLOW_TEST_AGENTS === '1';
  const resolvedBin = resolveCliExecutable(input.bin, {
    allowedBasenames: allowTestAgents ? [...CAI_CLI_BINARIES, 'node'] : CAI_CLI_BINARIES
  });
  // codeql[js/path-injection]
  const canonicalCwd = fs.realpathSync(input.cwd);
  // codeql[js/path-injection]
  if (!fs.statSync(canonicalCwd).isDirectory()) {
    throw new Error(`cai cwd is not a directory: ${input.cwd}`);
  }
  return new Promise<CaiRunOutcome>((resolve, reject) => {
    const startedAt = Date.now();
    // resolvedBin is the canonical path returned by the allowlist gate
    // above (denied dirs refused, shell: false, argv array).
    // codeql[js/command-line-injection]
    const child = spawn(resolvedBin, input.argv, {
      // canonicalCwd is the realpath-verified repo directory above.
      // codeql[js/path-injection]
      cwd: canonicalCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: input.env,
      shell: false
    });
    let stdout = '';
    let stdoutBytes = 0;
    let stdoutExceeded = false;
    let stderrTail = '';
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const killChild = () => {
      try {
        if (!child.killed) {
          child.kill('SIGTERM');
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          }, CAI_KILL_GRACE_MS);
          killTimer.unref?.();
        }
      } catch {}
    };
    const finish = (outcome: CaiRunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(outcome);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild();
      reject(err);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);

    if (input.clientSignal) {
      if (input.clientSignal.aborted) {
        fail(new DOMException('Client aborted request', 'AbortError'));
        return;
      }
      input.clientSignal.addEventListener(
        'abort',
        () => fail(new DOMException('Client aborted request', 'AbortError')),
        { once: true }
      );
    }

    try {
      child.stdin.end();
    } catch {}
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutExceeded) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > CAI_STDOUT_MAX_BYTES) {
        stdoutExceeded = true;
        killChild();
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stdout.on('error', () => {});
    // stderr is piped, so it MUST be drained: a child that logs more
    // than the OS pipe buffer blocks mid-run. Retain only a tail.
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-CAI_STDERR_TAIL_BYTES);
    });
    child.stderr.on('error', () => {});
    child.on('error', err => fail(err instanceof Error ? err : new Error(String(err))));
    child.on('close', (code, signal) => {
      finish({
        stdout,
        stderrTail,
        exitCode: code,
        signal: signal || null,
        timedOut,
        stdoutExceeded,
        durationMs: Date.now() - startedAt
      });
    });
  });
}

export interface CaiFileResult {
  path: string;
  /** Porcelain status code after the run (e.g. ' M', '??', 'A '). */
  status: string;
  kind: 'created' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'changed';
  additions?: number;
  deletions?: number;
}

export interface CaiGitSnapshot {
  /** path -> porcelain XY status code. */
  entries: Map<string, string>;
  head: string | null;
}

/** Parse `git status --porcelain=v1 -z` output into path -> XY code. */
export function parseGitStatusPorcelain(raw: string): Map<string, string> {
  const entries = new Map<string, string>();
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.length < 4) continue;
    const code = part.slice(0, 2);
    const filePath = part.slice(3);
    if (!filePath) continue;
    entries.set(filePath, code);
    // Rename/copy entries carry the original path as the next NUL field.
    if (code.includes('R') || code.includes('C')) i++;
  }
  return entries;
}

function classifyStatus(code: string): CaiFileResult['kind'] {
  if (code === '??') return 'untracked';
  if (code.includes('D')) return 'deleted';
  if (code.includes('R') || code.includes('C')) return 'renamed';
  if (code.includes('A')) return 'created';
  if (code.includes('M')) return 'modified';
  return 'changed';
}

/**
 * Per-file results of a run: entries whose status appeared or changed
 * between the before/after snapshots are the run's edits; entries
 * identical in both are pre-existing dirt the run did not touch.
 */
export function diffCaiFileResults(
  before: Map<string, string>,
  after: Map<string, string>,
  numstat?: Map<string, { additions: number; deletions: number }>
): { changed: CaiFileResult[]; preExisting: string[] } {
  const changed: CaiFileResult[] = [];
  const preExisting: string[] = [];
  for (const [filePath, code] of after) {
    if (before.get(filePath) === code) {
      preExisting.push(filePath);
      continue;
    }
    const stats = numstat?.get(filePath);
    changed.push({
      path: filePath,
      status: code,
      kind: classifyStatus(code),
      ...(stats ? { additions: stats.additions, deletions: stats.deletions } : {})
    });
  }
  // A file dirty before and clean after was reverted/removed by the run.
  for (const filePath of before.keys()) {
    if (!after.has(filePath)) {
      changed.push({ path: filePath, status: '  ', kind: 'changed' });
    }
  }
  changed.sort((a, b) => a.path.localeCompare(b.path));
  preExisting.sort();
  return { changed, preExisting };
}

/** Parse `git diff --numstat -z` into path -> line counts. */
export function parseGitNumstat(
  raw: string
): Map<string, { additions: number; deletions: number }> {
  const out = new Map<string, { additions: number; deletions: number }>();
  for (const part of raw.split('\0')) {
    if (!part) continue;
    const match = part.match(/^(\d+|-)\t(\d+|-)\t(.+)$/s);
    if (!match) continue;
    out.set(match[3], {
      additions: match[1] === '-' ? 0 : Number(match[1]),
      deletions: match[2] === '-' ? 0 : Number(match[2])
    });
  }
  return out;
}

let cachedGitBin: string | null | undefined;
function resolveGitBin(): string | null {
  if (cachedGitBin !== undefined) return cachedGitBin;
  // Adapter-chosen system tool, not a config value: resolveGitExecutable
  // applies the location/writability discipline without the basename
  // re-check that wrapper installs (alternatives/Nix) would trip.
  cachedGitBin = resolveGitExecutable();
  return cachedGitBin;
}

function runGit(
  repoRoot: string,
  args: string[],
  maxBuffer = 16 * 1024 * 1024
): Promise<string | null> {
  const gitBin = resolveGitBin();
  if (!gitBin) return Promise.resolve(null);
  // repoRoot is the canonical work-tree root from validateCaiRepo.
  let canonicalRoot: string;
  try {
    // codeql[js/path-injection]
    canonicalRoot = fs.realpathSync(repoRoot);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    execFile(
      gitBin,
      args,
      // codeql[js/path-injection]
      { cwd: canonicalRoot, timeout: 30000, maxBuffer, env: buildChildEnv() },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

/** Snapshot working-tree status + HEAD. Null when git is unavailable. */
export async function snapshotCaiRepo(repoRoot: string): Promise<CaiGitSnapshot | null> {
  const [status, headRaw] = await Promise.all([
    runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    runGit(repoRoot, ['rev-parse', 'HEAD'])
  ]);
  if (status === null) return null;
  return {
    entries: parseGitStatusPorcelain(status),
    head: headRaw ? headRaw.trim() || null : null
  };
}

export interface CaiDiffCapture {
  snapshot: CaiGitSnapshot;
  diffText: string;
  numstat: Map<string, { additions: number; deletions: number }>;
}

/** Capture after-state: status, unified diff (staged + unstaged), numstat. */
export async function captureCaiDiff(repoRoot: string): Promise<CaiDiffCapture | null> {
  // `git diff HEAD` covers staged + unstaged in one call; it fails on
  // an unborn HEAD (repo with no commits), where we fall back to the
  // two-call form.
  const [snapshot, diffHead, numstatHead] = await Promise.all([
    snapshotCaiRepo(repoRoot),
    runGit(repoRoot, ['diff', 'HEAD', '--no-color']),
    runGit(repoRoot, ['diff', 'HEAD', '--numstat', '-z'])
  ]);
  if (!snapshot) return null;
  if (diffHead !== null && numstatHead !== null) {
    return { snapshot, diffText: diffHead, numstat: parseGitNumstat(numstatHead) };
  }
  const [unstaged, staged, numstatRaw, stagedNumstatRaw] = await Promise.all([
    runGit(repoRoot, ['diff', '--no-color']),
    runGit(repoRoot, ['diff', '--cached', '--no-color']),
    runGit(repoRoot, ['diff', '--numstat', '-z']),
    runGit(repoRoot, ['diff', '--cached', '--numstat', '-z'])
  ]);
  const numstat = parseGitNumstat(numstatRaw || '');
  for (const [filePath, stats] of parseGitNumstat(stagedNumstatRaw || '')) {
    const existing = numstat.get(filePath);
    numstat.set(filePath, {
      additions: (existing?.additions || 0) + stats.additions,
      deletions: (existing?.deletions || 0) + stats.deletions
    });
  }
  const parts: string[] = [];
  if (staged && staged.trim()) parts.push(staged);
  if (unstaged && unstaged.trim()) parts.push(unstaged);
  return { snapshot, diffText: parts.join('\n'), numstat };
}

export interface CaiMeasuredUsage {
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  gatewayCalls: number;
}

function sqliteUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Measured usage for a run: sum request_logs for the scoped key's
 * owner over the run window. request_logs has no per-key column, so
 * this owner+window join includes any other traffic by the same
 * owner in the window — callers must disclose that. Returns null
 * when the query fails or no rows match (usage unmeasured, never
 * estimated).
 */
export function measureCaiUsage(
  ownerUserId: string,
  startMs: number,
  endMs: number
): CaiMeasuredUsage | null {
  try {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(cost_usd), 0) AS cost_usd
           FROM request_logs
          WHERE user_id = ? AND timestamp >= ? AND timestamp <= ?`
      )
      .get(ownerUserId, sqliteUtcTimestamp(startMs), sqliteUtcTimestamp(endMs)) as
      | { calls: number; prompt_tokens: number; completion_tokens: number; cost_usd: number }
      | undefined;
    if (!row || !row.calls) return null;
    return {
      promptTokens: Number(row.prompt_tokens) || 0,
      completionTokens: Number(row.completion_tokens) || 0,
      costUsd: Number(row.cost_usd) || 0,
      gatewayCalls: Number(row.calls) || 0
    };
  } catch {
    return null;
  }
}

/**
 * Translate harness mcpServers[] into cai's MCP config shape
 * (`{"mcpServers": {...}}`, Phase 3). The scoped key is attached as
 * an Authorization header ONLY for loopback/LAN HTTP endpoints — it
 * must never leak to an arbitrary configured URL. Unsupported
 * entries are skipped and reported, never silently dropped.
 */
export function buildCaiMcpServersConfig(
  servers: readonly HarnessMcpServerConfig[],
  scopedKey: string
): { config: Record<string, unknown>; skipped: string[] } {
  const mcpServers: Record<string, unknown> = {};
  const skipped: string[] = [];
  for (const server of servers) {
    const name = (server.name || '').trim();
    const endpoint = (server.endpoint || '').trim();
    const transport = server.transport || 'http';
    if (!name || !endpoint) {
      skipped.push(name || '(unnamed)');
      continue;
    }
    if (transport === 'http' || transport === 'sse') {
      const entry: Record<string, unknown> = { transport, url: endpoint };
      if (isLoopbackOrLanEndpoint(endpoint)) {
        entry.headers = { Authorization: `Bearer ${scopedKey}` };
      }
      mcpServers[name] = entry;
    } else if (transport === 'stdio') {
      const scriptPath = endpoint.replace(/^stdio:\/\//, '');
      if (/\.(mjs|cjs|js)$/.test(scriptPath)) {
        mcpServers[name] = { transport: 'stdio', command: 'node', args: [scriptPath] };
      } else {
        skipped.push(name);
      }
    } else {
      skipped.push(name);
    }
  }
  return { config: { mcpServers }, skipped };
}

/** Cap the prompt for argv; returns the (possibly truncated) prompt + flag. */
export function capCaiPrompt(prompt: string): { prompt: string; truncated: boolean } {
  if (prompt.length <= CAI_PROMPT_MAX_CHARS) return { prompt, truncated: false };
  const marker = '\n\n[Eluvix: prompt truncated to fit the cai argv limit]';
  return {
    prompt: prompt.slice(0, CAI_PROMPT_MAX_CHARS - marker.length) + marker,
    truncated: true
  };
}

function approvalSummary(cfg: CaiResolvedConfig, stripped: string[]): string {
  const parts: string[] = [];
  if (cfg.approvals === 'read-only') {
    parts.push('read-only policy (--dry-run; no file modifications)');
  } else if (cfg.approvals === 'auto-deny') {
    parts.push('auto-deny policy (no --yes; every confirmation denied headlessly)');
  } else if (cfg.allowShell) {
    parts.push(
      'file tools AND shell commands auto-approved (--yes-always-commands, explicit allowShell)'
    );
  } else {
    parts.push('file tools auto-approved (--yes); shell commands denied');
    if (cfg.approvals === 'surface') {
      parts.push('surface policy degraded to file-tools-only (no interactive approver headlessly)');
    }
  }
  if (stripped.length > 0) {
    parts.push(`${stripped.join('/')} stripped from autoApproveTools`);
  }
  return parts.join('; ');
}

export async function forwardCaiHarness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  _timeoutMs = 60000,
  clientSignal?: AbortSignal,
  scope?: RequestScope,
  hops = 0
): Promise<Response> {
  // The cai dispatch channel carries text only: forwarding a
  // tool-bearing request would silently drop the tools. Fail the
  // attempt instead so router failover can pick another upstream.
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    throw new Error(
      'cai harness does not support client tool calling; refusing to silently drop request tools'
    );
  }

  const cfg = await resolveCaiConfig(upstream, scope);
  if (cfg.approvals === 'never') {
    throw new Error('cai dispatch refused by approval policy "never"');
  }
  const repo = validateCaiRepo(cfg.repoPath);
  const gatewayKey = await resolveCaiGatewayKey(upstream);
  const { stripped } = filterCaiAutoApproveTools(cfg.autoApproveTools, cfg.allowOrchestrate);

  // Mid-loop guard on the outbound prompt (multica/opencode pattern):
  // a blocked prompt is refused before any spawn.
  let promptText = buildHarnessPrompt(request.messages || [], { includeHistory: true });
  const promptCheck = inspectHarnessObservation(
    promptText,
    'cai_prompt',
    upstream.harness?.midLoopGuard
  );
  if (!promptCheck.allowed) {
    throw new Error(promptCheck.blockedReason || 'Blocked by Eluvix cai mid-loop PromptGuard');
  }
  promptText = promptCheck.sanitizedText;
  const capped = capCaiPrompt(promptText);
  promptText = capped.prompt;

  // MCP seam (Phase 3): configured mcpServers[] win; mcpEnabled wires
  // the local eluvix-mcp stdio server for the key owner. The config
  // (which may carry the scoped key in a header) travels via a 0600
  // temp file, never argv.
  let mcpTempDir: string | null = null;
  let mcpServersFile: string | undefined;
  const mcpNotes: string[] = [];
  const effectiveMcpServers: HarnessMcpServerConfig[] =
    cfg.mcpServers.length > 0
      ? cfg.mcpServers
      : cfg.mcpEnabled
        ? [
            {
              name: 'eluvix-mcp',
              endpoint: cfg.mcpStdioPath || defaultEluvixMcpStdioPath() || '',
              transport: 'stdio'
            }
          ]
        : [];
  if (effectiveMcpServers.length > 0) {
    const { config, skipped } = buildCaiMcpServersConfig(effectiveMcpServers, gatewayKey.key);
    if (skipped.length > 0) {
      mcpNotes.push(`MCP servers skipped (unsupported shape): ${skipped.join(', ')}`);
    }
    if (Object.keys(config.mcpServers as Record<string, unknown>).length > 0) {
      mcpTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-cai-mcp-'));
      mcpServersFile = path.join(mcpTempDir, 'mcp-servers.json');
      fs.writeFileSync(mcpServersFile, JSON.stringify(config), { mode: 0o600 });
    }
  }

  // Resolve the binary through the spawn gate; operator extra args
  // are scanned for approval/credential/config smuggling.
  let cmdArray: string[];
  if (Array.isArray(cfg.command) && cfg.command.length > 0) {
    cmdArray = [...cfg.command, ...cfg.args];
  } else if (typeof cfg.command === 'string' && cfg.command.trim().length > 0) {
    cmdArray = [cfg.command.trim(), ...cfg.args];
  } else {
    cmdArray = ['cai'];
  }
  assertCaiExtraArgsSafe(cmdArray.slice(1), cfg.allowShell);
  const allowTestAgents = process.env.ELUVIX_ALLOW_TEST_AGENTS === '1';
  let resolvedBin: string;
  try {
    resolvedBin = resolveCliExecutable(cmdArray[0].trim(), {
      allowedBasenames: allowTestAgents ? [...CAI_CLI_BINARIES, 'node'] : CAI_CLI_BINARIES
    });
  } catch (err) {
    if (mcpTempDir) fs.rmSync(mcpTempDir, { recursive: true, force: true });
    throw new Error(
      `cai CLI not available (${err instanceof Error ? err.message : String(err)}). ` +
        'Install the operator-owned `cai` binary (`pip install crewsaidarr`) on this ' +
        'machine — Eluvix never ships it.'
    );
  }
  const argv = [...cmdArray.slice(1), ...buildCaiArgv(cfg, promptText, mcpServersFile)];
  const childEnv = buildCaiChildEnv(cfg.gatewayUrl, gatewayKey.key);
  void hops; // G9: hop budget is never forwarded into the child's gateway calls.

  const servedModel = 'harness/cai';
  const completionId = `chatcmpl-cai-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const runStartedMs = Date.now();

  let outcome: CaiRunOutcome;
  const before = await snapshotCaiRepo(repo.root);
  try {
    outcome = await runCaiProcess({
      bin: resolvedBin,
      argv,
      cwd: repo.cwd,
      env: childEnv,
      timeoutMs: cfg.timeoutMs,
      clientSignal
    });
  } finally {
    if (mcpTempDir) {
      try {
        fs.rmSync(mcpTempDir, { recursive: true, force: true });
      } catch {}
    }
  }
  const runEndedMs = Date.now();

  // The git diff is the source of truth (exit code is not).
  const capture = await captureCaiDiff(repo.root);
  let changed: CaiFileResult[] = [];
  let preExisting: string[] = [];
  let diffText = '';
  let headMoved = false;
  if (before && capture) {
    const results = diffCaiFileResults(before.entries, capture.snapshot.entries, capture.numstat);
    changed = results.changed;
    preExisting = results.preExisting;
    diffText = capture.diffText;
    headMoved = Boolean(before.head && capture.snapshot.head && before.head !== capture.snapshot.head);
  }
  const usage = measureCaiUsage(gatewayKey.userId, runStartedMs, runEndedMs);

  // Repo-bound session record (continuity lives in the working tree;
  // this row carries repo + kind for the workbench).
  const prefixHash =
    upstream.harness?.kvPrefixPinning === true
      ? computeHarnessKvPrefixHash(request.messages, request.tools, cfg.mcpServers)
      : undefined;
  if (scope?.sessionId) {
    const lastUser = [...(request.messages || [])].reverse().find(m => m.role === 'user');
    try {
      upsertHarnessSession({
        sessionId: scope.sessionId,
        userId: scope.userId || 'default',
        title: messageText(lastUser).replace(/\s+/g, ' ').trim().slice(0, 120) || undefined,
        harnessKind: 'cai',
        agentId: upstream.harness?.agentId || 'cai',
        endpoint: repo.root,
        kvPrefixHash: prefixHash || null
      });
    } catch {}
  }

  // Transcript guard: stdout is untrusted agent output re-ingested
  // into the caller's context. Unlike multica (which throws), a
  // blocked transcript still returns the diff report — the files on
  // disk changed either way, and hiding that would be worse.
  const transcriptCheck = inspectHarnessObservation(
    outcome.stdout.trim(),
    'cai_transcript',
    upstream.harness?.midLoopGuard
  );
  const transcript = transcriptCheck.allowed ? transcriptCheck.sanitizedText : '';

  const exitLabel = outcome.timedOut
    ? `timed out after ${cfg.timeoutMs}ms (SIGTERM, then SIGKILL)`
    : outcome.stdoutExceeded
      ? 'killed: stdout exceeded the 8 MiB cap'
      : outcome.signal
        ? `terminated by ${outcome.signal}`
        : `exit code ${outcome.exitCode}`;
  const edited = changed.length > 0;
  const headline = outcome.timedOut
    ? `cai run ${exitLabel}. Partial edits (if any) are in the working tree below.`
    : !edited && outcome.exitCode === 0
      ? 'cai exited 0 but made no edits. Exit code is not a success signal — ' +
        'the git diff is empty (a dead gateway also exits 0 after retries).'
      : !edited
        ? `cai run finished with ${exitLabel} and made no edits.`
        : `cai run finished with ${exitLabel}; ${changed.length} file(s) changed in the working tree.`;

  const report: string[] = [
    '---',
    'cai run report (Eluvix harness/cai)',
    `- repo: ${repo.root}${repo.branch ? ` (branch ${repo.branch})` : ' (detached HEAD)'}` +
      (repo.cwd !== repo.root ? `, cwd ${repo.cwd}` : ''),
    `- outcome: ${headline}`,
    `- duration: ${(outcome.durationMs / 1000).toFixed(1)}s; model ${cfg.architectModel || cfg.model}` +
      (cfg.architectModel ? ' (architect) ' : ' ') +
      `via gateway ${cfg.gatewayUrl} as key owner ${gatewayKey.userId}`,
    `- approvals: ${approvalSummary(cfg, stripped)}; auto-commit off`
  ];
  if (capped.truncated) report.push('- prompt was truncated to fit the argv limit');
  for (const note of mcpNotes) report.push(`- ${note}`);
  if (!before || !capture) {
    report.push('- git diff capture unavailable (git binary not resolvable); edits unverified');
  } else if (edited) {
    report.push('- files changed:');
    for (const file of changed) {
      const counts =
        file.additions !== undefined || file.deletions !== undefined
          ? ` (+${file.additions || 0}/-${file.deletions || 0})`
          : '';
      report.push(`  - ${file.kind}: ${file.path}${counts}`);
    }
  } else {
    report.push('- files changed: none');
  }
  if (preExisting.length > 0) {
    report.push(
      `- pre-existing dirty files untouched by this run: ${preExisting.join(', ')}`
    );
  }
  if (headMoved) {
    report.push(
      '- WARNING: HEAD moved during the run — something committed despite ' +
        '--no-auto-commits (shell-enabled runs can commit); review git log'
    );
  }
  if (usage) {
    report.push(
      `- usage (measured from request_logs for key owner ${gatewayKey.userId} over the ` +
        `run window; includes any other traffic by that owner in the window): ` +
        `${usage.promptTokens} prompt / ${usage.completionTokens} completion tokens, ` +
        `$${usage.costUsd.toFixed(4)} across ${usage.gatewayCalls} gateway call(s)`
    );
  } else {
    report.push(
      '- usage: unmeasured (no request_logs rows matched the key owner in the run ' +
        'window); token counts are reported as 0, not estimated'
    );
  }
  if (!transcriptCheck.allowed) {
    report.push('- transcript withheld: blocked by the mid-loop PromptGuard');
  }
  if (outcome.stderrTail.trim() && (outcome.exitCode !== 0 || outcome.timedOut)) {
    report.push(`- stderr tail: ${outcome.stderrTail.trim().slice(-500)}`);
  }
  report.push(
    '- review gate: nothing was applied or committed by Eluvix — review the ' +
      'working tree diff before committing.'
  );

  let text = transcript ? `${transcript}\n\n${report.join('\n')}` : report.join('\n');
  if (diffText.trim()) {
    const cappedDiff =
      diffText.length > CAI_DIFF_MAX_CHARS
        ? diffText.slice(0, CAI_DIFF_MAX_CHARS) + '\n[diff truncated by Eluvix]'
        : diffText;
    text += `\n\n\`\`\`diff\n${cappedDiff}\n\`\`\``;
  }

  const promptTokens = usage?.promptTokens ?? 0;
  const completionTokens = usage?.completionTokens ?? 0;
  const headers = new Headers({
    'x-eluvix-model': servedModel,
    'x-eluvix-harness': 'cai',
    'x-eluvix-cai-repo': encodeURIComponent(repo.root),
    'x-eluvix-cai-files-changed': String(changed.length),
    'x-eluvix-cai-exit-code': outcome.exitCode === null ? 'null' : String(outcome.exitCode),
    'x-eluvix-prompt-tokens': String(promptTokens),
    'x-eluvix-completion-tokens': String(completionTokens)
  });
  if (prefixHash) headers.set('x-eluvix-prefix-hash', prefixHash);
  if (outcome.timedOut) headers.set('x-eluvix-cai-timed-out', 'true');

  if (!request.stream) {
    const payload = {
      id: completionId,
      object: 'chat.completion',
      created,
      model: servedModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop'
        }
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens
      }
    };
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify(payload), { status: 200, headers });
  }

  // Streaming: the run completes whole before anything is emitted
  // (one-shot batch), so the report is a single delta chunk.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const chunk = (delta: unknown, finish: string | null) =>
        encoder.encode(
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: servedModel,
            choices: [{ index: 0, delta, finish_reason: finish }]
          })}\n\n`
        );
      ctrl.enqueue(chunk({ role: 'assistant', content: '' }, null));
      ctrl.enqueue(chunk({ content: text }, null));
      ctrl.enqueue(chunk({}, 'stop'));
      ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
      ctrl.close();
    }
  });
  headers.set('Content-Type', 'text/event-stream; charset=utf-8');
  headers.set('Cache-Control', 'no-cache, no-transform');
  return new Response(stream, { status: 200, headers });
}
