import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { resolveCliExecutable, PYTHON_CLI_BINARIES } from '../cli-exec.js';
import { buildHarnessPrompt, messageText } from './prompt.js';
import { buildChildEnv } from './env.js';
import { resolveUpstreamSecret } from '../secrets.js';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';
import { getAppPaths } from '../paths.js';
import { setBounded, DEFAULT_MAX_CACHE_ENTRIES } from '../bounded-map.js';
import type { AntigravitySdkHarnessConfig } from './types.js';

/**
 * Antigravity SDK harness adapter (`HarnessKind 'antigravity-sdk'`).
 *
 * Eluvix hosts a Google Antigravity SDK agent (Python `google-antigravity`,
 * pinned in docs to 0.1.24, Research Preview/Alpha) by spawning the shipped
 * runner script (`assets/antigravity-sdk-runner.py`) under the operator's
 * own Python — the operator installs the SDK; Eluvix never bundles/vendors
 * it or any model. Distinct from the `antigravity` upstream type (the `agy`
 * CLI for cloud Gemini).
 *
 * Modes (see AntigravitySdkHarnessConfig): `litert` (LiteRTAgentConfig,
 * on-device checkpoint, gpu/npu), `openai` (LocalOpenAIAgentConfig against
 * an unauthenticated local server), `gemini` (LocalAgentConfig, cloud).
 *
 * Wire protocol: one JSON job spec on the runner's stdin (prompt, mode
 * config, conversation_id, MCP servers, policy posture), JSON-lines events
 * on stdout (chunk / tool_call / tool_result / usage / done / error).
 * The Gemini API key travels inside the stdin spec only: never argv (world-
 * readable via /proc), never env (the child-env denylist strips GEMINI_* /
 * *_API_KEY by design, and an env key would be inherited by every
 * grandchild the SDK spawns — its harness binary, MCP servers, tools).
 * Stdin keeps the secret in the runner process's memory, handed straight
 * to LocalAgentConfig(api_key=…).
 *
 * Nested dispatch: the SDK's LocalOpenAIAgentConfig cannot send an
 * Authorization header or `x-eluvix-hops` (model + base_url only, HTTP
 * inside its compiled harness binary), so `openai` mode pointed back at
 * the Eluvix gateway (:3588) or desktop daemon (:3001) is refused
 * explicitly rather than failing auth silently. The supported nested
 * path is the Eluvix MCP stdio server (mcpEnabled), identity-scoped to
 * the requesting user; its route tool is excluded from the default
 * allowlist and hop-guarded inside the MCP server when enabled.
 *
 * Safety posture mirrors multica: tool-bearing client requests are
 * refused (never silently dropped), approval 'never' refuses dispatch,
 * SDK policies are deny-by-default with a read-only builtin set allowed
 * (interactive ask_user IPC is deferred — mutating tools are denied
 * headlessly), workspaces only when the operator configures them.
 */

/** Grace period between SIGTERM and SIGKILL when cleaning up the runner. */
const SDK_KILL_GRACE_MS = 2000;
/** Only the tail of the runner's stderr is retained for diagnostics. */
const SDK_STDERR_TAIL_BYTES = 8192;
/** Cap on total runner stdout (streamed text + events). */
const SDK_STDOUT_MAX_BYTES = 16 * 1024 * 1024;
/** Cap on a single JSON-lines event. */
const SDK_LINE_MAX_BYTES = 1024 * 1024;

/** Eluvix's own ports: Next.js gateway and desktop daemon. */
export const ELUVIX_GATEWAY_PORT = 3588;
export const ELUVIX_DESKTOP_PORT = 3001;

/**
 * SDK builtin tools allowed under the deny-by-default posture. Verified
 * against google-antigravity 0.1.24 BuiltinTools values. Everything else
 * (run_command, create_file, edit_file, generate_image, invoke_subagent,
 * schedule, search_web, read_url_content, ask_question, run_workflow)
 * is denied headlessly.
 */
export const ANTIGRAVITY_SDK_READONLY_TOOLS: readonly string[] = [
  'view_file',
  'list_directory',
  'find_file',
  'search_directory',
  'finish'
];

/**
 * Default Eluvix MCP tools exposed to the agent when mcpEnabled: read-only
 * discovery/explain/memory-query only. eluvix_route_chat (nested dispatch),
 * generate/transcribe/store tools are excluded unless the operator lists
 * them explicitly in mcpEnabledTools.
 */
export const ANTIGRAVITY_SDK_DEFAULT_MCP_TOOLS: readonly string[] = [
  'eluvix_list_models',
  'eluvix_explain_route',
  'eluvix_memory_query',
  'switchyard_capabilities',
  'switchyard_classify_task',
  'switchyard_explain_route'
];

export interface AntigravitySdkResolvedConfig {
  mode: 'litert' | 'openai' | 'gemini';
  modelPath?: string;
  backend: 'gpu' | 'npu';
  enableSpeculativeDecoding: boolean;
  cacheDir?: string;
  model?: string;
  baseUrl?: string;
  readonlyTools: string[];
  mcpEnabled: boolean;
  mcpEnabledTools: string[];
  workspaces: string[];
  approvals: string;
  sessionMode: string;
  cwd: string;
  /** Full argv prefix: [python, runner] or the operator's command override. */
  argvPrefix: string[];
  sdk: AntigravitySdkHarnessConfig;
}

export interface AntigravitySdkUsage {
  promptTokens: number;
  completionTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
}

export type AntigravitySdkEvent =
  | { type: 'chunk'; text: string }
  | { type: 'tool_call'; name: string; serverName?: string }
  | { type: 'tool_result'; name: string; error?: string }
  | { type: 'usage'; usage: AntigravitySdkUsage }
  | { type: 'done'; conversationId?: string; stopReason?: string }
  | { type: 'error'; message: string };

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isLoopbackOrLanHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  const m = h.match(/^172\.(\d{1,3})\./);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

/**
 * True when an openai-mode base_url points at Eluvix itself (gateway or
 * desktop daemon on a loopback/LAN host). The SDK cannot authenticate to
 * either, so this is refused with an explanation instead of a silent 401.
 */
export function isEluvixOwnEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    return (
      (port === ELUVIX_GATEWAY_PORT || port === ELUVIX_DESKTOP_PORT) &&
      isLoopbackOrLanHost(url.hostname)
    );
  } catch {
    return false;
  }
}

function packageAssetPath(...segments: string[]): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/harness and dist/harness are both two levels below the package root.
  const candidates = [
    path.join(here, '..', '..', ...segments),
    path.join(here, '..', ...segments)
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) return candidate;
    } catch {}
  }
  return null;
}

/** Absolute path of the shipped Python runner, or null when not found. */
export function defaultAntigravitySdkRunnerPath(): string | null {
  return packageAssetPath('assets', 'antigravity-sdk-runner.py');
}

/** Absolute path of the built Eluvix MCP stdio server, or null. */
export function defaultEluvixMcpStdioPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', 'mcp-stdio.js'),
    path.join(here, '..', '..', 'dist', 'mcp-stdio.js')
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) return candidate;
    } catch {}
  }
  return null;
}

/**
 * Validate + resolve the SDK harness config for an upstream. Throws with
 * an operator-actionable message on any invalid mode configuration —
 * dispatch fails closed rather than guessing.
 */
export async function resolveAntigravitySdkConfig(
  upstream: UpstreamConfig,
  request?: ChatRequest
): Promise<AntigravitySdkResolvedConfig> {
  const harnessCfg = upstream.harness || { kind: 'antigravity-sdk' as const };
  const sdk: AntigravitySdkHarnessConfig =
    (harnessCfg as { antigravitySdk?: AntigravitySdkHarnessConfig }).antigravitySdk ||
    ({} as AntigravitySdkHarnessConfig);
  const mode = sdk.mode;
  if (mode !== 'litert' && mode !== 'openai' && mode !== 'gemini') {
    throw new Error(
      'Antigravity SDK harness requires harness.antigravitySdk.mode ' +
        '("litert" | "openai" | "gemini"); refusing to guess a mode'
    );
  }

  let modelPath: string | undefined;
  let backend: 'gpu' | 'npu' = 'gpu';
  let cacheDir: string | undefined;
  let model: string | undefined;
  let baseUrl: string | undefined;

  if (mode === 'litert') {
    const rawPath = (sdk.modelPath || '').trim();
    if (!rawPath) {
      throw new Error(
        'Antigravity SDK litert mode requires harness.antigravitySdk.modelPath ' +
          '(absolute path to an imported .litertlm checkpoint)'
      );
    }
    modelPath = expandHome(rawPath);
    if (!path.isAbsolute(modelPath)) {
      throw new Error(
        `Antigravity SDK litert modelPath must be an absolute path (got "${rawPath}"); ` +
          'the SDK does not resolve relative checkpoint paths'
      );
    }
    const rawBackend = (sdk.backend as string | undefined) || 'gpu';
    if (rawBackend !== 'gpu' && rawBackend !== 'npu') {
      throw new Error(
        `Antigravity SDK litert backend must be "gpu" or "npu" (got "${rawBackend}"); ` +
          'LiteRTAgentConfig has no CPU backend — use the litert upstream ' +
          '(litert-lm serve) for CPU inference'
      );
    }
    backend = rawBackend;
    if (sdk.cacheDir) {
      cacheDir = expandHome(sdk.cacheDir.trim());
      if (!path.isAbsolute(cacheDir)) {
        throw new Error('Antigravity SDK litert cacheDir must be an absolute path');
      }
    }
  } else if (mode === 'openai') {
    baseUrl = (sdk.baseUrl || '').trim();
    model = (sdk.model || '').trim() || undefined;
    if (!baseUrl) {
      throw new Error(
        'Antigravity SDK openai mode requires harness.antigravitySdk.baseUrl ' +
          '(e.g. http://localhost:11434/v1 for Ollama)'
      );
    }
    if (!model) {
      throw new Error(
        'Antigravity SDK openai mode requires harness.antigravitySdk.model ' +
          '(the model name the local server serves)'
      );
    }
    if (isEluvixOwnEndpoint(baseUrl)) {
      throw new Error(
        'Antigravity SDK openai mode refuses baseUrl pointing at Eluvix itself ' +
          `(gateway :${ELUVIX_GATEWAY_PORT} / desktop :${ELUVIX_DESKTOP_PORT}): ` +
          'LocalOpenAIAgentConfig cannot send an Authorization header or ' +
          'x-eluvix-hops, so nested dispatch back into the Eluvix gateway is ' +
          'not supported in v1. Point baseUrl at an unauthenticated local ' +
          'server (Ollama, LM Studio), or enable the Eluvix MCP tools ' +
          '(antigravitySdk.mcpEnabled) for routed access.'
      );
    }
    const check = await validateUpstreamHttpEndpoint(baseUrl, {
      allowLoopbackAndLan: true
    });
    if (!check.ok) {
      throw new Error(
        `Antigravity SDK openai baseUrl rejected by the SSRF guard: ${check.reason || 'invalid endpoint'}`
      );
    }
  } else {
    // gemini
    model =
      (sdk.model || '').trim() ||
      (request?.model && /^gemini-/i.test(request.model) ? request.model : undefined);
    if (!model) {
      throw new Error(
        'Antigravity SDK gemini mode requires harness.antigravitySdk.model ' +
          '(e.g. "gemini-2.5-flash")'
      );
    }
  }

  const readonlyTools = Array.from(
    new Set([
      ...ANTIGRAVITY_SDK_READONLY_TOOLS,
      ...(Array.isArray(sdk.readonlyTools)
        ? sdk.readonlyTools.map(t => String(t).trim()).filter(Boolean)
        : [])
    ])
  );
  const mcpEnabledTools =
    Array.isArray(sdk.mcpEnabledTools) && sdk.mcpEnabledTools.length > 0
      ? sdk.mcpEnabledTools.map(t => String(t).trim()).filter(Boolean)
      : [...ANTIGRAVITY_SDK_DEFAULT_MCP_TOOLS];
  const workspaces = Array.isArray(sdk.workspaces)
    ? sdk.workspaces.map(w => expandHome(String(w).trim())).filter(Boolean)
    : [];
  for (const ws of workspaces) {
    if (!path.isAbsolute(ws)) {
      throw new Error(
        `Antigravity SDK workspace must be an absolute path (got "${ws}")`
      );
    }
  }

  // Spawn argv: an explicit command array is the full prefix (operator
  // override / test stub); a command string overrides the interpreter.
  // Otherwise [python, shipped-runner]. The interpreter always passes the
  // cli-exec spawn gate; extra harness.args append after the runner.
  const allowTestAgents = process.env.ELUVIX_ALLOW_TEST_AGENTS === '1';
  const allowedBasenames = allowTestAgents
    ? [...PYTHON_CLI_BINARIES, 'node']
    : PYTHON_CLI_BINARIES;
  let argvPrefix: string[];
  if (Array.isArray(harnessCfg.command) && harnessCfg.command.length > 0) {
    const rawBin = String(harnessCfg.command[0]).trim();
    let resolvedBin: string;
    try {
      resolvedBin = resolveCliExecutable(rawBin, { allowedBasenames });
    } catch (err) {
      throw new Error(
        `Antigravity SDK runner command not available (${err instanceof Error ? err.message : String(err)})`
      );
    }
    argvPrefix = [resolvedBin, ...harnessCfg.command.slice(1).map(String)];
  } else {
    const pythonRaw =
      (typeof harnessCfg.command === 'string' && harnessCfg.command.trim()) ||
      (sdk.pythonPath || '').trim() ||
      'python3';
    let pythonBin: string;
    try {
      pythonBin = resolveCliExecutable(pythonRaw, { allowedBasenames });
    } catch (err) {
      throw new Error(
        `Antigravity SDK Python interpreter not available (${err instanceof Error ? err.message : String(err)}). ` +
          'Install Python 3.10+ and `pip install google-antigravity==0.1.24` ' +
          'into it (or set harness.antigravitySdk.pythonPath to that ' +
          'interpreter) — Eluvix never bundles the SDK.'
      );
    }
    const runnerPath = sdk.runnerPath
      ? expandHome(sdk.runnerPath.trim())
      : defaultAntigravitySdkRunnerPath();
    if (!runnerPath || !fs.existsSync(/*turbopackIgnore: true*/ runnerPath)) {
      throw new Error(
        'Antigravity SDK runner script not found' +
          (sdk.runnerPath ? ` at "${sdk.runnerPath}"` : ' in the router-core assets') +
          '; set harness.antigravitySdk.runnerPath to the shipped ' +
          'antigravity-sdk-runner.py'
      );
    }
    argvPrefix = [pythonBin, runnerPath];
  }
  if (Array.isArray(harnessCfg.args) && harnessCfg.args.length > 0) {
    argvPrefix = [...argvPrefix, ...harnessCfg.args.map(String)];
  }

  return {
    mode,
    ...(modelPath ? { modelPath } : {}),
    backend,
    enableSpeculativeDecoding: sdk.enableSpeculativeDecoding === true,
    ...(cacheDir ? { cacheDir } : {}),
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    readonlyTools,
    mcpEnabled: sdk.mcpEnabled === true,
    mcpEnabledTools,
    workspaces,
    approvals: harnessCfg.approvals || harnessCfg.approvalPolicy || 'auto-approve-readonly',
    sessionMode: harnessCfg.sessionMode || 'per-request',
    cwd: harnessCfg.cwd || process.cwd(),
    argvPrefix,
    sdk
  };
}

/** Parse one JSON-lines event from the runner. Returns null on malformed input. */
export function parseAntigravitySdkEvent(line: string): AntigravitySdkEvent | null {
  let parsed: any;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  switch (parsed.type) {
    case 'chunk':
      return typeof parsed.text === 'string' ? { type: 'chunk', text: parsed.text } : null;
    case 'tool_call':
      return typeof parsed.name === 'string'
        ? {
            type: 'tool_call',
            name: parsed.name,
            ...(typeof parsed.server_name === 'string'
              ? { serverName: parsed.server_name }
              : {})
          }
        : null;
    case 'tool_result':
      return typeof parsed.name === 'string'
        ? {
            type: 'tool_result',
            name: parsed.name,
            ...(typeof parsed.error === 'string' && parsed.error
              ? { error: parsed.error }
              : {})
          }
        : null;
    case 'usage': {
      const num = (v: unknown) =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
      const promptTokens = num(parsed.prompt_tokens);
      const completionTokens = num(parsed.completion_tokens);
      const thoughtsTokens = num(parsed.thoughts_tokens);
      const totalTokens =
        num(parsed.total_tokens) || promptTokens + completionTokens + thoughtsTokens;
      return {
        type: 'usage',
        usage: { promptTokens, completionTokens, thoughtsTokens, totalTokens }
      };
    }
    case 'done':
      return {
        type: 'done',
        ...(typeof parsed.conversation_id === 'string' && parsed.conversation_id
          ? { conversationId: parsed.conversation_id }
          : {}),
        ...(typeof parsed.stop_reason === 'string' && parsed.stop_reason
          ? { stopReason: parsed.stop_reason }
          : {})
      };
    case 'error':
      return {
        type: 'error',
        message:
          typeof parsed.message === 'string' && parsed.message
            ? parsed.message
            : 'Antigravity SDK runner reported an error'
      };
    default:
      return null;
  }
}

interface SdkSessionState {
  conversationId: string;
}

/** Per-(upstream, user, session) SDK conversation reuse. Bounded. */
const sdkSessions = new Map<string, SdkSessionState>();

function sessionKey(upstream: UpstreamConfig, scope?: RequestScope): string {
  return `${upstream.id}:${scope?.userId || 'default'}:${scope?.sessionId || 'default'}`;
}

/** Test hook: forget cached SDK conversation ids. */
export function clearAntigravitySdkSessions(): void {
  sdkSessions.clear();
}

interface RunnerHandle {
  events: AsyncIterable<AntigravitySdkEvent>;
  kill: () => void;
}

/**
 * Spawn the runner and yield its events as they arrive. Bounded output,
 * deadline + client-abort kill (SIGTERM, then SIGKILL after grace),
 * malformed lines are a hard error (a runner speaking garbage must not
 * silently produce a truncated completion).
 */
function spawnRunner(
  cfg: AntigravitySdkResolvedConfig,
  spec: Record<string, unknown>,
  timeoutMs: number,
  clientSignal: AbortSignal | undefined,
  hops: number
): RunnerHandle {
  const childEnv = buildChildEnv({
    ELUVIX_ORIGIN: 'harness',
    ELUVIX_HOPS: String(hops + 1)
  });
  const child: ChildProcessWithoutNullStreams = spawn(cfg.argvPrefix[0], cfg.argvPrefix.slice(1), {
    cwd: cfg.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv
  });

  let stderrTail = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-SDK_STDERR_TAIL_BYTES);
  });
  child.stderr.on('error', () => {});
  child.stdin.on('error', () => {});
  try {
    child.stdin.write(JSON.stringify(spec));
    child.stdin.end();
  } catch {}

  let killTimer: NodeJS.Timeout | null = null;
  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    try {
      child.kill('SIGTERM');
    } catch {}
    killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, SDK_KILL_GRACE_MS);
    killTimer.unref?.();
  };

  const queue: Array<
    | { kind: 'event'; event: AntigravitySdkEvent }
    | { kind: 'error'; error: Error }
    | { kind: 'end' }
  > = [];
  let waiter: (() => void) | null = null;
  const push = (item: (typeof queue)[number]) => {
    queue.push(item);
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  };

  let buffer = '';
  let totalBytes = 0;
  let failed = false;
  const fail = (error: Error) => {
    if (failed) return;
    failed = true;
    kill();
    push({ kind: 'error', error });
  };

  const timer = setTimeout(() => {
    fail(
      new DOMException(
        `Antigravity SDK harness timed out after ${timeoutMs}ms`,
        'TimeoutError'
      )
    );
  }, timeoutMs);
  timer.unref?.();

  const onAbort = () => {
    fail(new DOMException('Client aborted request', 'AbortError'));
  };
  if (clientSignal) {
    if (clientSignal.aborted) {
      // Defer so the consumer sees the error through the iterator.
      queueMicrotask(onAbort);
    } else {
      clientSignal.addEventListener('abort', onAbort, { once: true });
    }
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (failed) return;
    totalBytes += chunk.length;
    if (totalBytes > SDK_STDOUT_MAX_BYTES) {
      fail(new Error(`Antigravity SDK runner output exceeded ${SDK_STDOUT_MAX_BYTES} bytes`));
      return;
    }
    buffer += chunk.toString('utf8');
    let newlineIdx: number;
    while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;
      if (line.length > SDK_LINE_MAX_BYTES) {
        fail(new Error('Antigravity SDK runner emitted an oversized event line'));
        return;
      }
      const event = parseAntigravitySdkEvent(line);
      if (!event) {
        fail(
          new Error(
            `Antigravity SDK runner emitted a malformed event line: ${line.slice(0, 200)}`
          )
        );
        return;
      }
      push({ kind: 'event', event });
    }
    if (buffer.length > SDK_LINE_MAX_BYTES) {
      fail(new Error('Antigravity SDK runner emitted an oversized event line'));
    }
  });
  child.stdout.on('error', () => {});
  child.on('error', err => {
    clearTimeout(timer);
    fail(
      new Error(
        `Antigravity SDK runner failed to start: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  });
  child.on('close', code => {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    if (clientSignal) clientSignal.removeEventListener('abort', onAbort);
    if (failed) return;
    const tail = buffer.trim();
    if (tail) {
      const event = parseAntigravitySdkEvent(tail);
      if (!event) {
        fail(
          new Error(
            `Antigravity SDK runner emitted a malformed event line: ${tail.slice(0, 200)}`
          )
        );
        return;
      }
      push({ kind: 'event', event });
    }
    if (code !== 0) {
      const stderr = stderrTail.trim();
      fail(
        new Error(
          `Antigravity SDK runner exited with code ${code}` +
            (stderr ? `: ${stderr.slice(-500)}` : '')
        )
      );
      return;
    }
    push({ kind: 'end' });
  });

  async function* iterate(): AsyncGenerator<AntigravitySdkEvent> {
    for (;;) {
      while (queue.length === 0) {
        await new Promise<void>(resolve => {
          waiter = resolve;
        });
      }
      const item = queue.shift()!;
      if (item.kind === 'event') {
        yield item.event;
      } else if (item.kind === 'error') {
        throw item.error;
      } else {
        return;
      }
    }
  }

  return { events: iterate(), kill };
}

export async function forwardAntigravitySdkHarness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  timeoutMs = 60000,
  clientSignal?: AbortSignal,
  scope?: RequestScope,
  hops = 0
): Promise<Response> {
  // The SDK dispatch channel carries text only: forwarding a tool-bearing
  // request would silently drop the client's tools (multica precedent).
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    throw new Error(
      'Antigravity SDK harness does not support client tool calling; refusing to silently drop request tools'
    );
  }

  const cfg = await resolveAntigravitySdkConfig(upstream, request);
  if (cfg.approvals === 'never') {
    throw new Error('Antigravity SDK dispatch refused by approval policy "never"');
  }

  // Gemini key: resolved per call, stdin-spec only (see header note).
  let apiKey: string | undefined;
  if (cfg.mode === 'gemini') {
    apiKey = (await resolveUpstreamSecret(upstream.apiKey))?.trim() || undefined;
    if (!apiKey) {
      throw new Error(
        'Antigravity SDK gemini mode requires a Gemini API key in the upstream ' +
          'apiKey (literal or SecretRef); anonymous cloud dispatch is refused'
      );
    }
  }

  const sKey = sessionKey(upstream, scope);
  const reuseSession = cfg.sessionMode !== 'per-request';
  const priorConversationId = reuseSession ? sdkSessions.get(sKey)?.conversationId : undefined;

  const messages = request.messages || [];
  const systemText = messages
    .filter(m => m.role === 'system')
    .map(m => messageText(m))
    .filter(t => t.trim().length > 0)
    .join('\n\n');
  // A resumed SDK conversation already holds prior turns; a fresh one
  // needs the labeled transcript folded in (prompt.ts semantics).
  const promptText = buildHarnessPrompt(
    messages.filter(m => m.role !== 'system'),
    { includeHistory: !priorConversationId }
  );

  // Eluvix MCP stdio wiring: identity = requesting/configured user, one
  // process per user, config path pinned explicitly. The MCP server's own
  // hop guard reads ELUVIX_HOPS from its environment when route tools are
  // operator-enabled.
  let mcpServers: Array<Record<string, unknown>> | undefined;
  if (cfg.mcpEnabled) {
    const mcpStdioPath = cfg.sdk.mcpStdioPath
      ? expandHome(cfg.sdk.mcpStdioPath.trim())
      : defaultEluvixMcpStdioPath();
    if (!mcpStdioPath || !fs.existsSync(/*turbopackIgnore: true*/ mcpStdioPath)) {
      throw new Error(
        'Antigravity SDK mcpEnabled requires the built Eluvix MCP stdio server ' +
          '(packages/router-core/dist/mcp-stdio.js); build router-core or set ' +
          'harness.antigravitySdk.mcpStdioPath'
      );
    }
    const configPath =
      process.env.ELUVIX_CONFIG_PATH ||
      path.join(getAppPaths('eluvix').configDir, 'config.json');
    mcpServers = [
      {
        name: 'eluvix',
        command: process.execPath,
        args: [mcpStdioPath, '--user', scope?.userId || 'default'],
        env: {
          ELUVIX_CONFIG_PATH: configPath,
          ELUVIX_ORIGIN: 'harness',
          ELUVIX_HOPS: String(hops + 1)
        },
        enabled_tools: cfg.mcpEnabledTools
      }
    ];
  }

  const spec: Record<string, unknown> = {
    prompt: promptText,
    mode: cfg.mode,
    ...(systemText ? { system_instructions: systemText } : {}),
    ...(cfg.mode === 'litert'
      ? {
          model_path: cfg.modelPath,
          backend: cfg.backend,
          enable_speculative_decoding: cfg.enableSpeculativeDecoding,
          ...(cfg.cacheDir ? { cache_dir: cfg.cacheDir } : {})
        }
      : {}),
    ...(cfg.mode === 'openai' ? { model: cfg.model, base_url: cfg.baseUrl } : {}),
    ...(cfg.mode === 'gemini' ? { model: cfg.model, api_key: apiKey } : {}),
    ...(priorConversationId
      ? {
          conversation_id: priorConversationId,
          session_continuation_mode: 'create_or_resume'
        }
      : {}),
    ...(mcpServers ? { mcp_servers: mcpServers } : {}),
    ...(cfg.workspaces.length > 0 ? { workspaces: cfg.workspaces } : {}),
    policies: {
      posture: 'deny-default-readonly',
      readonly_tools: cfg.readonlyTools,
      ...(mcpServers ? { mcp_tools: cfg.mcpEnabledTools } : {})
    }
  };

  const servedModel =
    cfg.mode === 'litert'
      ? `antigravity-sdk/litert:${path.basename(cfg.modelPath || 'model')}`
      : `antigravity-sdk/${cfg.mode}:${cfg.model || 'default'}`;
  const completionId = `chatcmpl-antigravity-sdk-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  const runner = spawnRunner(cfg, spec, timeoutMs, clientSignal, hops);

  const rememberConversation = (conversationId?: string) => {
    if (reuseSession && conversationId) {
      setBounded(sdkSessions, sKey, { conversationId }, DEFAULT_MAX_CACHE_ENTRIES);
    }
  };

  if (!request.stream) {
    let text = '';
    let usage: AntigravitySdkUsage | undefined;
    let conversationId: string | undefined;
    let stopReason: string | undefined;
    for await (const event of runner.events) {
      if (event.type === 'chunk') {
        text += event.text;
      } else if (event.type === 'usage') {
        usage = event.usage;
      } else if (event.type === 'done') {
        conversationId = event.conversationId;
        stopReason = event.stopReason;
      } else if (event.type === 'error') {
        throw new Error(`Antigravity SDK harness error: ${event.message}`);
      }
      // tool_call / tool_result events are the agent's internal activity;
      // they are not surfaced as client tool calls in v1.
    }
    rememberConversation(conversationId);
    const promptTokens =
      usage?.promptTokens ?? Math.ceil((systemText.length + promptText.length) / 4);
    const completionTokens = usage?.completionTokens ?? Math.ceil(text.length / 4);
    const totalTokens = usage?.totalTokens ?? promptTokens + completionTokens;
    const payload = {
      id: completionId,
      object: 'chat.completion',
      created,
      model: servedModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: stopReason === 'max_tokens' ? 'length' : 'stop'
        }
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
        ...(usage && usage.thoughtsTokens > 0
          ? { thoughts_tokens: usage.thoughtsTokens }
          : {})
      }
    };
    const headers = new Headers({
      'Content-Type': 'application/json',
      'x-eluvix-model': servedModel,
      'x-eluvix-harness': 'antigravity-sdk',
      'x-eluvix-prompt-tokens': String(promptTokens),
      'x-eluvix-completion-tokens': String(completionTokens)
    });
    if (conversationId) {
      headers.set('x-eluvix-antigravity-sdk-conversation', conversationId);
    }
    return new Response(JSON.stringify(payload), { status: 200, headers });
  }

  // Streaming: SSE chunks are emitted as runner events arrive. A runner
  // error mid-stream becomes a terminal SSE error frame (headers are
  // already sent); usage rides the final chunk when the client asked for
  // stream usage, and always in the x-eluvix token headers' place — the
  // final chunk carries it unconditionally so accounting never loses it.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const chunk = (delta: unknown, finish: string | null, extra?: object) =>
        encoder.encode(
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: servedModel,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(extra || {})
          })}\n\n`
        );
      let usage: AntigravitySdkUsage | undefined;
      let conversationId: string | undefined;
      let stopReason: string | undefined;
      try {
        ctrl.enqueue(chunk({ role: 'assistant', content: '' }, null));
        for await (const event of runner.events) {
          if (event.type === 'chunk') {
            if (event.text) ctrl.enqueue(chunk({ content: event.text }, null));
          } else if (event.type === 'usage') {
            usage = event.usage;
          } else if (event.type === 'done') {
            conversationId = event.conversationId;
            stopReason = event.stopReason;
          } else if (event.type === 'error') {
            throw new Error(event.message);
          }
        }
        rememberConversation(conversationId);
        ctrl.enqueue(
          chunk({}, stopReason === 'max_tokens' ? 'length' : 'stop', {
            ...(usage
              ? {
                  usage: {
                    prompt_tokens: usage.promptTokens,
                    completion_tokens: usage.completionTokens,
                    total_tokens: usage.totalTokens
                  }
                }
              : {}),
            ...(conversationId
              ? { x_eluvix_conversation_id: conversationId }
              : {})
          })
        );
        ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
        ctrl.close();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          ctrl.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                error: { message: `Antigravity SDK harness error: ${message}`, type: 'harness_error' }
              })}\n\n`
            )
          );
          ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
          ctrl.close();
        } catch {}
      }
    },
    cancel() {
      runner.kill();
    }
  });
  const headers = new Headers({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'x-eluvix-model': servedModel,
    'x-eluvix-harness': 'antigravity-sdk'
  });
  return new Response(stream, { status: 200, headers });
}
