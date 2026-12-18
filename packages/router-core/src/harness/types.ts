export type HarnessKind =
  | 'hermes'
  | 'trueforge'
  | 'opencode'
  | 'swe-agent'
  | 'cline'
  | 'plandex'
  | 'acp'
  | 'openhands'
  | 'mastra'
  | 'letta'
  | 'a2a'
  | 'multica'
  | 'antigravity-sdk';

export type HarnessApprovalPolicy = 'auto-deny' | 'auto-approve-readonly' | 'read-only' | 'surface' | 'never';

export type HarnessSessionMode = 'per-request' | 'per-eluvix-session' | 'per-conversation';

export interface HarnessMcpServerConfig {
  name: string;
  endpoint: string;
  transport?: 'stdio' | 'sse' | 'unix' | 'http';
  tools?: string[];
}

export interface HarnessMidLoopGuardConfig {
  enabled?: boolean;
  redactPii?: boolean;
  redactionStyle?: 'token' | 'asterisk' | 'hash';
  stripInjection?: boolean;
  blockOnInjection?: boolean;
}

/**
 * Multica-specific harness options (kind 'multica').
 *
 * Multica is a source-available team workspace that drives agent CLIs on
 * operator machines. Eluvix dispatches work into it by spawning the
 * operator-installed `multica` CLI (never a bundled binary — the Multica
 * License forbids embedding) and polling run state back. The credential is
 * the calling user's own Multica PAT (`mul_…`), held in
 * `UpstreamConfig.apiKey` (literal or SecretRef); it is resolved per call
 * and injected into the direct child's environment only — see
 * harness/multica.ts and the MULTICA_TOKEN denylist entry in env.ts.
 */
export interface MulticaHarnessConfig {
  /**
   * Multica server URL (the backend, e.g. `http://localhost:8080` for a
   * self-host, or the in-cluster service address). Overrides
   * `UpstreamConfig.endpoint` for the CLI `--server-url` flag. Validated
   * with the SSRF guard (loopback/LAN carve-out) before use.
   */
  serverUrl?: string;
  /**
   * Multica workspace UUID. Overrides the CLI `--workspace-id` flag.
   * Defaults to `RequestScope.companyId` (paperclip mapping) when set,
   * else the CLI's configured default workspace.
   */
  workspaceId?: string;
  /**
   * Multica CLI profile name (`--profile`). Isolates server/token/
   * workspace when the operator runs several Multica instances.
   */
  profile?: string;
  /**
   * Multica project name passed to `issue create --project`.
   */
  project?: string;
  /**
   * Milliseconds between `issue runs` polls while waiting for a dispatched
   * run to finish. Default 5000.
   */
  pollIntervalMs?: number;
  /**
   * Opt-in transcript ingestion (phase d): when true, transcripts of
   * runs dispatched through this upstream are pulled into Eluvix memory
   * by a background poller once the run is terminal. Default false —
   * transcripts contain code and secrets, so nothing is ingested unless
   * the operator enables it for this upstream. Every write-back goes
   * through the T5 scan gate (prompt-guard + PII scrub) and is scoped to
   * the owning user only.
   */
  ingestTranscripts?: boolean;
  /**
   * Milliseconds between ingestion sweeps when `ingestTranscripts` is
   * true. Default 60000. Clamped to 10000–600000 by the ingestion
   * module.
   */
  ingestPollIntervalMs?: number;
}

/**
 * Antigravity SDK harness options (kind 'antigravity-sdk').
 *
 * Eluvix hosts a Google Antigravity SDK agent (Python `google-antigravity`,
 * pinned in docs to 0.1.24 — Research Preview/Alpha) by spawning the
 * shipped runner script (`packages/router-core/assets/
 * antigravity-sdk-runner.py`) under the operator's own Python, where the
 * operator installed the SDK. Eluvix never bundles/vendors the SDK or any
 * model. This is distinct from the `antigravity` upstream type, which
 * spawns the `agy` CLI for cloud Gemini.
 *
 * Modes map to the SDK config classes:
 * - `litert`: `LiteRTAgentConfig` over an imported `.litertlm` checkpoint
 *   (local; backend gpu/npu only — the SDK has no CPU backend here).
 * - `openai`: `LocalOpenAIAgentConfig(model, base_url)` against an
 *   unauthenticated local OpenAI-compatible server (Ollama, LM Studio).
 *   The SDK cannot send Authorization headers or `x-eluvix-hops`, so
 *   pointing `baseUrl` back at the Eluvix gateway/desktop daemon (nested
 *   dispatch) is refused explicitly in v1.
 * - `gemini`: `LocalAgentConfig` cloud Gemini; the API key is the
 *   upstream `apiKey` (literal or SecretRef), resolved per call and
 *   delivered to the runner over stdin only — never argv, never env.
 *   Cloud locality: refused under `egressPolicy: 'local-only'`.
 */
export interface AntigravitySdkHarnessConfig {
  /** SDK config mode. Required — locality and validation derive from it. */
  mode: 'litert' | 'openai' | 'gemini';
  /** litert: absolute path to the `.litertlm` checkpoint (`~/` is expanded). */
  modelPath?: string;
  /** litert: accelerator backend. The SDK supports gpu/npu only (no cpu). */
  backend?: 'gpu' | 'npu';
  /** litert: multi-token-prediction speculative decoding. Default false. */
  enableSpeculativeDecoding?: boolean;
  /** litert: compilation cache directory (absolute path). */
  cacheDir?: string;
  /** openai/gemini: model name (e.g. `gemma4:26b`, `gemini-2.5-flash`). */
  model?: string;
  /** openai: base URL of the local server. SSRF-validated before use. */
  baseUrl?: string;
  /** Python interpreter with google-antigravity installed. Default `python3`. */
  pythonPath?: string;
  /** Runner script override. Default: the shipped assets runner. */
  runnerPath?: string;
  /**
   * Extra SDK builtin tool names allowed under the deny-by-default policy
   * posture, on top of the default read-only set (view_file,
   * list_directory, find_file, search_directory, finish). Exact SDK tool
   * names only; mutating tools stay denied headlessly — interactive
   * ask_user approval IPC is deferred.
   */
  readonlyTools?: string[];
  /**
   * Wire the Eluvix MCP stdio server into the agent (identity = the
   * requesting/configured user, one process per user, no admin tools).
   * Opt-in, default false.
   */
  mcpEnabled?: boolean;
  /**
   * Eluvix MCP tools exposed + policy-allowed when `mcpEnabled`.
   * Default: read-only subset (list models, explain route, memory query,
   * switchyard explain/classify/capabilities). `eluvix_route_chat` is
   * excluded by default (nested dispatch); enabling it is an explicit
   * operator choice and still hop-guarded inside the MCP server.
   */
  mcpEnabledTools?: string[];
  /** mcp-stdio.js override (default: resolved from the router-core package). */
  mcpStdioPath?: string;
  /**
   * Workspace directories granted to the SDK agent. Only what the
   * operator lists here — no implicit cwd grant. Default: none.
   */
  workspaces?: string[];
}

export interface HarnessConfig {
  kind: HarnessKind;
  agentId?: string;
  command?: string | string[];
  args?: string[];
  cwd?: string;
  approvals?: HarnessApprovalPolicy;
  approvalPolicy?: HarnessApprovalPolicy;
  /**
   * Explicit allowlist of tool names eligible for auto-approval under the
   * 'auto-approve-readonly' / 'read-only' policies (security audit M-4).
   * Auto-approval is NEVER inferred from a tool's title or a read-only-
   * looking name pattern — titles are self-descriptive labels supplied by
   * the agent/server being approved. A permission request is auto-approved
   * only when the tool's name appears verbatim in this list.
   * Default: empty — nothing is auto-approved.
   */
  autoApproveTools?: string[];
  sessionMode?: HarnessSessionMode;
  /**
   * Whether the harness's underlying model provider is local to this machine/LAN.
   * Defaults to true when the harness points back at local Eluvix or local Ollama/vLLM.
   */
  providerIsLocal?: boolean;
  /**
   * Optional linked SandboxNode endpoint or runtime type for isolated code execution.
   */
  sandboxEndpoint?: string;
  sandboxType?: 'docker-local' | 'daytona' | 'e2b';
  /**
   * Run TrueForge or Eluvix-forked OpenCode directly in-process inside @eluvix/router-core
   * with zero HTTP hop overhead. Also inferred when endpoint uses `trueforge://`,
   * `inprocess://`, or `opencode-eluvix://`.
   */
  embedded?: boolean;
  /**
   * Enable Eluvix deep-fork harness extensions (client tool-calling bridge,
   * mid-loop PromptGuard/PrivacyGuard tool-observation scrubbing, per-turn Switchyard
   * model tiering, and deterministic KV-cache prefix hash pinning).
   */
  deepIntegration?: boolean;
  /**
   * Alias for `deepIntegration` when targeting the Eluvix-forked OpenCode runtime.
   */
  forked?: boolean;
  /**
   * Governed MCP servers injected directly into the harness session.
   */
  mcpServers?: HarnessMcpServerConfig[];
  /**
   * Mid-loop PromptGuard (indirect prompt injection) & PrivacyGuard (PII/secret DLP)
   * applied to every tool observation and harness output chunk before context re-ingestion.
   */
  midLoopGuard?: HarnessMidLoopGuardConfig;
  /**
   * Enable per-step Switchyard model tiering across multi-turn agent loops
   * (Tier-1 local for mechanical tool calls, Tier-4 frontier for synthesis).
   */
  switchyardTiering?: boolean;
  /**
   * Compute and attach deterministic KV-cache prefix hashes (`x-eluvix-prefix-hash`)
   * across multi-turn harness trajectories for DeepSeek MLA FP8 / Mooncake / NIXL reuse.
   */
  kvPrefixPinning?: boolean;
  /**
   * Dual-model Architect/Plan model override (used by Cline Plan/Act).
   */
  architectModel?: string;
  /**
   * Dual-model Editor/Act model override (used by Cline Plan/Act).
   */
  editorModel?: string;
  /**
   * Repository map token budget (`default: 1024`).
   */
  repoMapTokens?: number;
  /**
   * Code edit format for Cline (`diff` | `udiff` | `whole` | `architect`).
   */
  editFormat?: 'diff' | 'udiff' | 'whole' | 'architect';
  /**
   * Agent-Computer Interface profile for SWE-agent (`default` | `cve-patch` | `test-repair`).
   */
  aciProfile?: 'default' | 'cve-patch' | 'test-repair';
  /**
   * Multica-specific options (kind 'multica' only). See MulticaHarnessConfig.
   */
  multica?: MulticaHarnessConfig;
  /**
   * Antigravity SDK options (kind 'antigravity-sdk' only).
   * See AntigravitySdkHarnessConfig.
   */
  antigravitySdk?: AntigravitySdkHarnessConfig;
}
