import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { resolveCliExecutable, PYTHON_CLI_BINARIES } from '../cli-exec.js';
import { getAppPaths } from '../paths.js';
import { buildHarnessPrompt } from './prompt.js';
import { buildChildEnv } from './env.js';
import { resolveUpstreamSecret } from '../secrets.js';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';
import type { Harness2HarnessConfig } from './types.js';

/**
 * Harness² harness adapter (`HarnessKind 'harness2'`) — deep/batch tier.
 *
 * Harness² (google-research/harness2, Apache-2.0, no releases; pinned
 * commit 6868817518876de8fd170c6a8354daca273b6191) is recursive harness
 * refinement (Propose–Probe–Compose): an executor agent attempts the
 * task, an improver model proposes/probes/composes edits to the harness
 * around it (system prompt, guardrails, memory, tool guidance, skills,
 * scripts, plugins), and a selector picks the final deliverable. It is
 * benchmark-shaped and ships no single-task prompt CLI.
 *
 * Entry point (verified against the pinned source): the core exposes a
 * programmatic single-task path. `harness2/core/spec.py` defines the
 * `BenchmarkAdapter` protocol ("Implement these and the whole method
 * works"); `harness2/demo.py` proves an ad-hoc adapter needs no benchmark
 * data (deterministic editors, no credentials); and
 * `harness2/core/schedule.py:run_task` drives one task end to end —
 * k base rollouts, one recursion mode, blind selection, summary.json —
 * with no judge involved (`adapter.score` is called only by
 * `core/judge.py`, which this adapter never invokes). So Eluvix ships a
 * Python runner (`assets/harness2-runner.py`, JSON spec on stdin →
 * JSON-lines events on stdout) that implements that protocol for one
 * ad-hoc task: prompt + isolated workspace in, selected deliverable out.
 * The runner runs under the operator's own Python, where the operator
 * installed Harness² at the pinned commit. Eluvix never bundles or
 * vendors Harness² or any benchmark; this integration is built on
 * Harness².
 *
 * Executor: OpenCode by default (Harness²'s pinned checkout launched via
 * bun; solver/improver models in `provider/model` syntax, defaulting to
 * `eluvix/…` so model traffic routes back through this gateway — see the
 * configurator recipe for the `eluvix` OpenCode provider block), or
 * Codex (`executor: 'codex'`) against the Eluvix Responses API. Upstream
 * posture, stated plainly: executor network access is unrestricted, and
 * Codex runs with approvals and sandbox disabled
 * (`--dangerously-bypass-approvals-and-sandbox`). The OpenCode executor
 * gets an `external_directory` permission fence around its workspace,
 * but its shell tools still run as the operator user.
 *
 * Auth: a chat-scoped, spend-capped, revocable `elx_` key from
 * `UpstreamConfig.apiKey` (literal or SecretRef), resolved per call and
 * injected into the direct child's environment only (see the
 * ELUVIX_API_KEY denylist entry in env.ts). It never appears in argv.
 * Upstream, `ELUVIX_API_KEY` is NOT in Harness²'s `SCRUB_ENV`, so it
 * reaches the executor/improver processes and the agent shell — that is
 * what makes the gateway callback work, and exactly why the key must be
 * chat-scoped and capped. Recursion multiplies model calls (~4k executor
 * rollouts + ~3k improver sessions per task upstream); the key cap is
 * the hard spend bound.
 *
 * Locality: cloud by default, fail closed (see isLocalUpstream in
 * cost.ts). `providerIsLocal: true` is the operator's assertion that
 * every model this node can reach is local; nothing derives locality
 * from the endpoint or the loopback gateway URL.
 *
 * Batch tier: the dispatch timeout is the harness's own budget
 * (default 30m, bounded 1m–4h), replacing the router's interactive
 * timeout for this upstream. Abort/timeout kills the whole process
 * group (runner + executor grandchildren).
 */

/** Pinned upstream commit this integration was verified against. */
export const HARNESS2_PINNED_COMMIT = '6868817518876de8fd170c6a8354daca273b6191';
/** Default solver/improver model: routed back through this gateway. */
export const HARNESS2_DEFAULT_SOLVER_MODEL = 'eluvix/qwen2.5-coder';
/** Default gateway base URL for executor/improver callbacks. */
export const HARNESS2_DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3588/api/v1';
/** Default recursion budget. */
export const HARNESS2_DEFAULT_K = 1;
export const HARNESS2_MIN_K = 1;
export const HARNESS2_MAX_K = 5;
/** Default batch-tier timeout (30m) and its bounds (1m–4h). */
export const HARNESS2_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const HARNESS2_MIN_TIMEOUT_MS = 60 * 1000;
export const HARNESS2_MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/** Grace period between SIGTERM and SIGKILL for the process group. */
const HARNESS2_KILL_GRACE_MS = 2000;
/** Only the tail of the runner's stderr is retained for diagnostics. */
const HARNESS2_STDERR_TAIL_BYTES = 8192;
/** Cap on runner stdout (JSON-lines events; deliverables can be long). */
const HARNESS2_STDOUT_MAX_BYTES = 8 * 1024 * 1024;

export interface Harness2ResolvedConfig {
  home?: string;
  pythonPath?: string;
  runnerPath?: string;
  executor: 'opencode' | 'codex';
  solverModel: string;
  improverModel: string;
  codexModel: string;
  gatewayUrl: string;
  k: number;
  mode: 'parallel' | 'sequential';
  workspaceDir?: string;
  runsDir?: string;
  timeoutMs: number;
  approvals: string;
  harness2: Harness2HarnessConfig;
}

export interface Harness2Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  costUsd?: number;
}

export interface Harness2RunResult {
  runId: string;
  status: string;
  deliverable: string;
  deliverableFiles: string[];
  chosenLabel?: string;
  summaryPath?: string;
  /** Null when the run artifacts expose no usage — reported as unknown, never invented. */
  usage: Harness2Usage | null;
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Resolve + validate the Harness² config for an upstream. Bounds are
 * enforced by refusal, not silent clamping: an out-of-range k/mode/
 * timeout is an operator error that changes spend by multiples, so the
 * dispatch fails with the bound named. The gateway URL is validated
 * with the SSRF guard (loopback/LAN carve-out) before it is handed to
 * the runner: the executor holds the gateway key, and a malicious
 * config value would otherwise point it at an arbitrary internal
 * address (e.g. cloud metadata).
 */
export async function resolveHarness2Config(
  upstream: UpstreamConfig
): Promise<Harness2ResolvedConfig> {
  const harnessCfg = upstream.harness || { kind: 'harness2' as const };
  const hc: Harness2HarnessConfig =
    (harnessCfg as { harness2?: Harness2HarnessConfig }).harness2 || {};

  const executor = hc.executor ?? 'opencode';
  if (executor !== 'opencode' && executor !== 'codex') {
    throw new Error(
      `Harness² executor must be "opencode" or "codex", got ${JSON.stringify(hc.executor)}`
    );
  }
  const k = hc.k ?? HARNESS2_DEFAULT_K;
  if (!Number.isInteger(k) || k < HARNESS2_MIN_K || k > HARNESS2_MAX_K) {
    throw new Error(
      `Harness² k (recursion budget) must be an integer in ` +
        `${HARNESS2_MIN_K}–${HARNESS2_MAX_K}, got ${JSON.stringify(hc.k)}`
    );
  }
  const mode = hc.mode ?? 'parallel';
  if (mode !== 'parallel' && mode !== 'sequential') {
    throw new Error(
      `Harness² mode must be "parallel" or "sequential", got ${JSON.stringify(hc.mode)}`
    );
  }
  const timeoutMs = hc.timeoutMs ?? HARNESS2_DEFAULT_TIMEOUT_MS;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs < HARNESS2_MIN_TIMEOUT_MS ||
    timeoutMs > HARNESS2_MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `Harness² timeoutMs must be in ${HARNESS2_MIN_TIMEOUT_MS}–${HARNESS2_MAX_TIMEOUT_MS} ` +
        `(batch tier, default ${HARNESS2_DEFAULT_TIMEOUT_MS}), got ${JSON.stringify(hc.timeoutMs)}`
    );
  }
  const solverModel = (hc.solverModel || HARNESS2_DEFAULT_SOLVER_MODEL).trim();
  if (!solverModel.includes('/')) {
    throw new Error(
      `Harness² solverModel must use OpenCode provider/model syntax ` +
        `(e.g. "${HARNESS2_DEFAULT_SOLVER_MODEL}"), got ${JSON.stringify(hc.solverModel)}`
    );
  }
  const improverModel = (hc.improverModel || solverModel).trim();
  if (!improverModel.includes('/')) {
    throw new Error(
      `Harness² improverModel must use OpenCode provider/model syntax, ` +
        `got ${JSON.stringify(hc.improverModel)}`
    );
  }
  const codexModel = (hc.codexModel || solverModel.split('/').slice(1).join('/')).trim();
  // Strip trailing slashes with a loop, not a regex: the value is
  // config-supplied and a backtracking pattern on it is a ReDoS surface
  // (CodeQL js/polynomial-redos).
  let gatewayUrl = (hc.gatewayUrl || HARNESS2_DEFAULT_GATEWAY_URL).trim();
  while (gatewayUrl.endsWith('/')) gatewayUrl = gatewayUrl.slice(0, -1);
  const check = await validateUpstreamHttpEndpoint(gatewayUrl, { allowLoopbackAndLan: true });
  if (!check.ok) {
    throw new Error(
      `Harness² gateway URL rejected by the SSRF guard: ${check.reason || 'invalid endpoint'}`
    );
  }
  return {
    home: hc.home ? expandHome(hc.home.trim()) : undefined,
    pythonPath: hc.pythonPath ? expandHome(hc.pythonPath.trim()) : undefined,
    runnerPath: hc.runnerPath ? expandHome(hc.runnerPath.trim()) : undefined,
    executor,
    solverModel,
    improverModel,
    codexModel,
    gatewayUrl,
    k,
    mode,
    workspaceDir: hc.workspaceDir ? expandHome(hc.workspaceDir.trim()) : undefined,
    runsDir: hc.runsDir ? expandHome(hc.runsDir.trim()) : undefined,
    timeoutMs,
    approvals: harnessCfg.approvals || harnessCfg.approvalPolicy || 'surface',
    harness2: hc
  };
}

/**
 * Resolve the chat-scoped gateway key from `upstream.apiKey` (literal or
 * SecretRef). Required: without it the executor/improver cannot call
 * back into Eluvix, and an anonymous dispatch would run an autonomous
 * agent with unrestricted network and no spend bound. Only `elx_` keys
 * are accepted — the admin password or a vendor key must never reach
 * the agent shell (upstream does not scrub ELUVIX_API_KEY).
 */
export async function resolveHarness2GatewayKey(upstream: UpstreamConfig): Promise<string> {
  const resolved = await resolveUpstreamSecret(upstream.apiKey);
  const key = (resolved || '').trim();
  if (!key) {
    throw new Error(
      'Harness² harness requires a chat-scoped, spend-capped elx_ key in the upstream ' +
        'apiKey (literal or SecretRef); anonymous dispatch is refused'
    );
  }
  if (!key.startsWith('elx_')) {
    throw new Error(
      'Harness² harness expects a chat-scoped elx_ gateway key; the configured ' +
        'credential does not look like one (never hand the agent shell an admin ' +
        'password or vendor key — upstream does not scrub ELUVIX_API_KEY)'
    );
  }
  return key;
}

/** Locate the shipped runner asset from either src/ or dist/ layout. */
export function harness2RunnerAssetPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', '..', 'assets', 'harness2-runner.py'),
    path.join(here, '..', 'assets', 'harness2-runner.py'),
    path.join(here, 'assets', 'harness2-runner.py')
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) return candidate;
    } catch {}
  }
  return null;
}

/**
 * Resolve the Python interpreter through the spawn gate. Order:
 * explicit `pythonPath`, then `<home>/.venv/bin/python` (the pinned
 * install recipe), then `python3` on PATH.
 */
export function resolveHarness2Python(cfg: Harness2ResolvedConfig): string {
  let raw = cfg.pythonPath;
  if (!raw && cfg.home) {
    const venvPython = path.join(cfg.home, '.venv', 'bin', 'python');
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ venvPython)) raw = venvPython;
    } catch {}
  }
  if (!raw) raw = 'python3';
  const allowTestAgents = process.env.ELUVIX_ALLOW_TEST_AGENTS === '1';
  try {
    return resolveCliExecutable(raw, {
      allowedBasenames: allowTestAgents
        ? [...PYTHON_CLI_BINARIES, 'node']
        : PYTHON_CLI_BINARIES
    });
  } catch (err) {
    throw new Error(
      `Harness² Python not available (${err instanceof Error ? err.message : String(err)}). ` +
        'Install Harness² at the pinned commit ' +
        `(${HARNESS2_PINNED_COMMIT}) in a Python 3.12 venv and set ` +
        'harness.harness2.home (and pythonPath if not <home>/.venv/bin/python) — ' +
        'Eluvix never ships Harness².'
    );
  }
}

interface RunnerEvent {
  type?: string;
  [key: string]: unknown;
}

function parseRunnerEvents(stdout: string): RunnerEvent[] {
  const events: RunnerEvent[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') events.push(parsed as RunnerEvent);
    } catch {
      // Non-JSON runner chatter is ignored; the done/error event decides.
    }
  }
  return events;
}

/**
 * Spawn the shipped runner as its own process group, feed it the JSON
 * job spec on stdin (prompt + config; the gateway key travels in the
 * environment only, never argv or the spec), and collect its JSON-lines
 * events with bounded capture. Abort/timeout kills the whole group so
 * executor grandchildren (bun/opencode, codex) cannot outlive the
 * dispatch.
 */
export function runHarness2Runner(
  pythonBin: string,
  runnerPath: string,
  spec: Record<string, unknown>,
  env: Record<string, string>,
  timeoutMs: number,
  clientSignal?: AbortSignal
): Promise<Harness2RunResult> {
  // Spawn-boundary gate, re-checked here so this exported entry point is
  // safe regardless of caller: the interpreter must resolve through
  // resolveCliExecutable's allowlist (python3/python, versioned names
  // included; `node` only under the explicit test-agents opt-in), and the
  // runner must be an existing file. Callers already resolved pythonBin
  // via resolveHarness2Python; re-resolving the canonical path is
  // idempotent.
  const allowTestAgents = process.env.ELUVIX_ALLOW_TEST_AGENTS === '1';
  const resolvedPython = resolveCliExecutable(pythonBin, {
    allowedBasenames: allowTestAgents
      ? [...PYTHON_CLI_BINARIES, 'node']
      : PYTHON_CLI_BINARIES
  });
  let runnerIsFile = false;
  try {
    runnerIsFile = fs.statSync(/*turbopackIgnore: true*/ runnerPath).isFile();
  } catch {}
  if (!runnerIsFile) {
    throw new Error(`Harness² runner script not found at "${runnerPath}"`);
  }
  return new Promise<Harness2RunResult>((resolve, reject) => {
    // resolvedPython is the canonical path returned by the allowlist gate
    // above (denied dirs refused, no shell, argv array); runnerPath is the
    // operator-configured shipped runner asset, verified a file above.
    // codeql[js/command-line-injection]
    const child = spawn(resolvedPython, [runnerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      detached: true
    });
    let stdout = '';
    let stdoutExceeded = false;
    let stderrTail = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {}
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), HARNESS2_KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const finishOk = (result: Harness2RunResult) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      finishErr(
        new DOMException(
          `Harness² dispatch timed out after ${timeoutMs}ms (batch-tier budget; ` +
            'raise harness.harness2.timeoutMs if the task needs longer)',
          'TimeoutError'
        )
      );
    }, timeoutMs);

    if (clientSignal) {
      if (clientSignal.aborted) {
        finishErr(new DOMException('Client aborted request', 'AbortError'));
        return;
      }
      clientSignal.addEventListener(
        'abort',
        () => finishErr(new DOMException('Client aborted request', 'AbortError')),
        { once: true }
      );
    }

    try {
      child.stdin.write(JSON.stringify(spec));
      child.stdin.end();
    } catch {}
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutExceeded) return;
      stdout += chunk.toString('utf8');
      if (stdout.length > HARNESS2_STDOUT_MAX_BYTES) {
        stdoutExceeded = true;
        finishErr(
          new Error(`Harness² runner output exceeded ${HARNESS2_STDOUT_MAX_BYTES} bytes`)
        );
      }
    });
    child.stdout.on('error', () => {});
    // stderr is piped, so it MUST be drained: a runner logging more than
    // the OS pipe buffer blocks mid-run and the dispatch times out.
    // Consume it, retaining only a bounded rolling tail.
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-HARNESS2_STDERR_TAIL_BYTES);
    });
    child.stderr.on('error', () => {});
    child.on('error', err => finishErr(err));
    child.on('close', code => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (settled) return;
      const events = parseRunnerEvents(stdout);
      const done = [...events].reverse().find(e => e.type === 'done');
      const errorEvent = [...events].reverse().find(e => e.type === 'error');
      if (code === 0 && done) {
        const usageRaw =
          done.usage && typeof done.usage === 'object'
            ? (done.usage as Record<string, unknown>)
            : null;
        const num = (v: unknown) =>
          typeof v === 'number' && Number.isFinite(v) ? v : undefined;
        const usage: Harness2Usage | null = usageRaw
          ? {
              promptTokens: num(usageRaw.prompt_tokens),
              completionTokens: num(usageRaw.completion_tokens),
              totalTokens: num(usageRaw.total_tokens),
              costUsd: num(usageRaw.cost_usd)
            }
          : null;
        finishOk({
          runId: String(done.run_id || spec.run_id || ''),
          status: String(done.status || 'ok'),
          deliverable: String(done.deliverable || ''),
          deliverableFiles: Array.isArray(done.deliverable_files)
            ? done.deliverable_files.map(String)
            : [],
          chosenLabel: done.chosen_label ? String(done.chosen_label) : undefined,
          summaryPath: done.summary_path ? String(done.summary_path) : undefined,
          usage:
            usage &&
            (usage.promptTokens !== undefined ||
              usage.completionTokens !== undefined ||
              usage.totalTokens !== undefined ||
              usage.costUsd !== undefined)
              ? usage
              : null
        });
        return;
      }
      const tail = stderrTail.trim();
      const message =
        (errorEvent && typeof errorEvent.message === 'string' && errorEvent.message) ||
        `Harness² runner failed (exit ${code})` + (tail ? `: ${tail.slice(-500)}` : '');
      finishErr(new Error(message));
    });
  });
}

export async function forwardHarness2Harness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  _timeoutMs = 60000,
  clientSignal?: AbortSignal,
  _scope?: RequestScope,
  hops = 0
): Promise<Response> {
  // The Harness² dispatch channel carries text only: forwarding a
  // tool-bearing request would silently drop the tools. Fail the attempt
  // instead so router failover can pick an upstream that supports them.
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    throw new Error(
      'Harness² harness does not support client tool calling; refusing to silently drop request tools'
    );
  }

  const cfg = await resolveHarness2Config(upstream);
  if (cfg.approvals === 'never') {
    throw new Error('Harness² dispatch refused by approval policy "never"');
  }
  const gatewayKey = await resolveHarness2GatewayKey(upstream);
  const pythonBin = resolveHarness2Python(cfg);
  const runnerPath = cfg.runnerPath || harness2RunnerAssetPath();
  if (!runnerPath || !fs.existsSync(/*turbopackIgnore: true*/ runnerPath)) {
    throw new Error(
      'Harness² runner script not found' +
        (cfg.runnerPath ? ` at "${cfg.runnerPath}"` : ' in the router-core assets') +
        '; set harness.harness2.runnerPath to the shipped assets/harness2-runner.py'
    );
  }

  const promptText = buildHarnessPrompt(request.messages || [], { includeHistory: true });
  if (!promptText.trim()) {
    throw new Error('Harness² dispatch requires a non-empty prompt');
  }

  const runId = `h2-${randomUUID().slice(0, 8)}`;
  const { dataDir } = getAppPaths('eluvix');
  const harness2DataDir = path.join(dataDir, 'harness2');
  // Per-request isolated workspace unless the operator configured one
  // (the runner copies it per rollout; the source is never mutated).
  const workspaceDir =
    cfg.workspaceDir || path.join(harness2DataDir, 'workspaces', runId);
  const runsDir = cfg.runsDir || path.join(harness2DataDir, 'runs');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const spec: Record<string, unknown> = {
    run_id: runId,
    prompt: promptText,
    executor: cfg.executor,
    solver_model: cfg.solverModel,
    improver_model: cfg.improverModel,
    codex_model: cfg.codexModel,
    gateway_url: cfg.gatewayUrl,
    k: cfg.k,
    mode: cfg.mode,
    workspace_dir: workspaceDir,
    runs_dir: runsDir,
    timeout_ms: cfg.timeoutMs,
    hops: hops + 1,
    ...(cfg.home ? { harness2_home: cfg.home } : {})
  };

  const childEnv = buildChildEnv({
    ELUVIX_ORIGIN: 'harness',
    ELUVIX_HOPS: String(hops + 1)
  });
  // Single intended injection point for the gateway key (see the
  // ELUVIX_API_KEY denylist entry in env.ts). buildChildEnv already
  // stripped it; the assignment below is deliberate and scoped to this
  // one child. The key never lives in process.env or argv.
  childEnv.ELUVIX_API_KEY = gatewayKey;
  // Harness² reads these at import time (config.py); shell values win
  // over the checkout .env, so the dispatch config is authoritative.
  childEnv.HARNESS2_SOLVER_MODEL = cfg.solverModel;
  childEnv.HARNESS2_IMPROVER_MODEL = cfg.improverModel;
  childEnv.HARNESS2_RUNS_DIR = runsDir;
  if (cfg.executor === 'codex') {
    childEnv.HARNESS2_CODEX_BASE_URL = cfg.gatewayUrl;
    childEnv.HARNESS2_CODEX_MODEL = cfg.codexModel;
    // config.py: VERTEX_PROXY_KEY = env HARNESS2_CODEX_API_KEY; the
    // codex config.toml env_key names VERTEX_PROXY_KEY. Inject both
    // spellings into this child only — upstream scrub_env strips
    // HARNESS2_CODEX_API_KEY before the executor, VERTEX_PROXY_KEY is
    // what codex itself reads.
    childEnv.HARNESS2_CODEX_API_KEY = gatewayKey;
    childEnv.VERTEX_PROXY_KEY = gatewayKey;
  }

  const result = await runHarness2Runner(
    pythonBin,
    runnerPath,
    spec,
    childEnv,
    cfg.timeoutMs,
    clientSignal
  );

  const servedModel = `harness2/${cfg.executor}`;
  const completionId = `chatcmpl-harness2-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const provenance =
    `\n\n---\nHarness² run ${result.runId} (executor ${cfg.executor}, k=${cfg.k}, ` +
    `mode ${cfg.mode}` +
    (result.chosenLabel ? `, selected ${result.chosenLabel}` : '') +
    `)` +
    (result.summaryPath ? ` — artifacts: ${result.summaryPath}` : '');
  const text =
    (result.deliverable.trim() ? result.deliverable : '(run completed with no deliverable text)') +
    provenance;

  // Usage: reported only when the run artifacts expose it; otherwise
  // explicitly unknown (header) with char-based estimates in the body,
  // mirroring the Multica adapter — never invented as measured.
  const usageReported = result.usage !== null;
  const promptTokens =
    result.usage?.promptTokens ?? Math.ceil(promptText.length / 4);
  const completionTokens =
    result.usage?.completionTokens ?? Math.ceil(text.length / 4);
  const totalTokens = result.usage?.totalTokens ?? promptTokens + completionTokens;

  const headers = new Headers({
    'x-eluvix-model': servedModel,
    'x-eluvix-harness': 'harness2',
    'x-eluvix-harness2-run': result.runId,
    'x-eluvix-harness2-usage': usageReported ? 'reported' : 'unknown',
    'x-eluvix-prompt-tokens': String(promptTokens),
    'x-eluvix-completion-tokens': String(completionTokens)
  });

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
        total_tokens: totalTokens
      }
    };
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify(payload), { status: 200, headers });
  }

  // Streaming: the deliverable arrives whole after the batch run, so it
  // is emitted as a single delta chunk followed by the stop chunk.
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
