import http, { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';
import {
  Eluvix,
  RouterConfig,
  UpstreamConfig,
  ChatRequest,
  ChatMessage,
  detectUpstreamModels,
  getOrCreateLocalCert,
  TlsCertificates,
  EluvixProviderAgent,
  getProviderSettings,
  redactProviderSettings,
  getProviderJobLogs,
  getOrCreateDesktopToken,
  getOrCreateDesktopAdminToken,
  isTrustedLocalOrigin,
  isAllowedLocalHost,
  desktopTokenEquals,
  extractDesktopToken,
  DESKTOP_TOKEN_HEADER,
  validateUpstreamHttpEndpoint,
  isBlockedSsrfHost,
  anthropicToOpenAiChatRequest,
  openAiToAnthropicMessageResponse,
  transformOpenAiSseToAnthropicSse,
  responsesInputToChatRequest,
  openAiChatToResponsesObject,
  transformOpenAiSseToResponsesSse,
  getStoredResponse,
  saveStoredResponse,
  PAPERCLIP_VIRTUAL_MODELS,
  parseVerifiedPaperclipRequestAsync,
  isLoopbackRemoteAddress,
  sanitizePaperclipIntegrationForDisplay,
  sanitizePaperclipKeyPolicyForDisplay,
  mergeEffectiveHops,
  listPersonas,
  resolvePersona,
  PersonaError,
  createDelegationService,
  createDbDelegationStore,
  DelegationError,
  composeBriefing,
  mirrorPaperclipGoalsToOpenProject,
  createCalendarService,
  createDbCalendarStore,
  calendarBriefingSection,
  createDbManifestStore,
  getSecretaryMemoryCore,
  isManifestActive,
  loadManifestForOwner,
  loadManifestToolCallCounts,
  ManifestError,
  MemoryCoreError,
  mintScopeManifest,
  closeScopeManifest,
  runSecretaryMaintenanceTick,
  SCOPE_TEMPLATES,
  switchScopeManifest,
  createMockupService,
  createDbMockupStore,
  createApprovalService,
  createDbApprovalStore,
  approvalsBriefingSection,
  delegatedWorkReportSection,
  isValidApiKeyScope,
  syncCalDavCalendar,
  syncIcsFeed,
  CalendarSyncError,
  isDedicatedAudioUpstreamType,
  resolvePersonaTtsVoice,
  pendingApprovalsNeedsUser,
  listNamedApiKeys,
  createNamedApiKey,
  revokeNamedApiKey,
  pruneExpiredTelemetry,
  getTelemetryDailyRollups,
  type ApiKeyScope,
  type PaperclipKeyPolicy,
  classifyPaperclipTask,
  evaluatePaperclipCandidateAssignments,
  recommendPaperclipAssignees,
  getPaperclipOutcomePriors,
  recordPaperclipAssignmentOutcome,
  recordPaperclipIssueClassification,
  resolveAndRecordPaperclipFeedback,
  getPaperclipUsageByCorrelation,
  globalCircuitBreaker,
  getEffectiveCostPer1kTokens,
  isLocalUpstream,
  getRollingSpendUsd,
  type PaperclipCandidateAgent,
  deleteStoredResponse,
  getDb,
  listDistillationPairs,
  formatDistillationAsSftJsonl,
  formatDistillationAsDpoJsonl,
  captureDistillationPair,
  recordBanditArmOutcome,
  estimatePromptComplexity,
  ELUVIX_MCP_PROTOCOL_VERSION,
  ELUVIX_MCP_TOOLS,
  ELUVIX_MCP_RESOURCES,
  handleEluvixMcpPayload,
  runEvalSuite,
  STARTER_GOLDEN_EVAL_SUITES,
  listAuditEvents,
  containIdentity,
  getZtAgentSummary,
  listContainedIdentities,
  unblockContainedIdentity,
  probeZtAgentSidecar,
  redactZtAgentConfigForApi,
  unblockSidecarIdentity,
  verifyAuditChain,
  createBatchFile,
  listBatchFiles,
  getBatchFileContent,
  createBatchJob,
  executeBatchJob,
  getBatchJob,
  listBatchJobs,
  cancelBatchJob,
  listPromptVersions,
  registerPromptVersion,
  promotePromptAlias,
  resolvePromptTemplate,
  listAlertWebhooks,
  registerAlertWebhook,
  deleteAlertWebhook,
  dispatchAlertWebhooks,
  inspectSafetensorsCheckpoint,
  AUTONOMY_TASKS,
  SecretaryConsoleError,
  buildCommitmentsBoard,
  getAutonomyDefaults,
  listSecretaryAuditForOwner,
  setAutonomyDefaults,
} from '@eluvixos/router-core';
import EventEmitter from 'node:events';

/** Request-body ceiling for the desktop API (audit L-12). */
const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** A stalled body must not pin a handler forever (audit L-12). */
const BODY_READ_TIMEOUT_MS = 30000;

export interface RequestLog {
  id: string;
  timestamp: string;
  model: string;
  upstream: string;
  status: number;
  durationMs: number;
  streaming: boolean;
}

/**
 * Synthesize standard OpenAI SSE chunks from a non-streaming JSON chat
 * completion. Mirrors the Next.js gateway's synthesis: a streaming client
 * (e.g. OpenCode's OpenAI-compatible provider) asked for `stream: true`
 * but the upstream answered JSON, so the JSON is re-expressed as
 * role/content/tool_calls/finish chunks plus `data: [DONE]` instead of
 * returning `application/json` to a client parsing an event stream.
 */
export function synthesizeChatCompletionSse(
  data: Record<string, any>,
  fallbackModel: string,
  opts: { includeUsageEstimate?: boolean; estimatedPromptTokens?: number; costUsd?: number } = {}
): string {
  const message = data?.choices?.[0]?.message ?? {};
  const content = message.content ?? data?.choices?.[0]?.text ?? '';
  const toolCalls = message.tool_calls;
  const finishReason = data?.choices?.[0]?.finish_reason || (toolCalls ? 'tool_calls' : 'stop');
  const model = data?.model || fallbackModel;
  const id = data?.id || `chatcmpl-${Date.now()}`;
  const created = data?.created || Math.floor(Date.now() / 1000);
  const chunk = (delta: unknown, finish: string | null, usage?: unknown) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  });
  const parts: string[] = [];
  parts.push(`data: ${JSON.stringify(chunk({ role: 'assistant', content: '' }, null))}\n\n`);
  if (content) {
    parts.push(`data: ${JSON.stringify(chunk({ content }, null))}\n\n`);
  }
  if (toolCalls) {
    parts.push(`data: ${JSON.stringify(chunk({ tool_calls: toolCalls }, null))}\n\n`);
  }
  // Usage: prefer the upstream's own usage (cost already injected by the
  // caller); otherwise estimate when the client asked for it, mirroring
  // the gateway's stream_options.include_usage handling.
  let usage =
    data?.usage && typeof data.usage === 'object' ? { ...data.usage } : undefined;
  if (!usage && opts.includeUsageEstimate) {
    const estPrompt = opts.estimatedPromptTokens || 0;
    const estCompletion = Math.max(1, Math.ceil(String(content || '').length / 4));
    usage = {
      prompt_tokens: estPrompt,
      completion_tokens: estCompletion,
      total_tokens: estPrompt + estCompletion,
      ...(Number.isFinite(opts.costUsd) ? { cost: opts.costUsd } : {}),
    };
  }
  parts.push(`data: ${JSON.stringify(chunk({}, finishReason, usage))}\n\n`);
  parts.push('data: [DONE]\n\n');
  return parts.join('');
}

/**
 * Hunt-3 C-M9: the chat token is least-privilege — it may only reach
 * inference and read-only discovery routes. Everything else (config,
 * provider, keys, export, webhooks, MCP, evals, audit, observability,
 * prompts/files/batches, distillation votes, paperclip health/feedback,
 * and any unknown route — fail closed) requires the admin token.
 * The admin token works everywhere, so the renderer can keep using one
 * token for its own UI calls while external tools get the chat token.
 */
export function isDesktopAdminRoute(pathname: string, method: string): boolean {
  const m = method.toUpperCase();
  // Health + model discovery.
  // Audit L1: peer discovery uses /api/health + /api/v1/models; the
  // least-privilege chat/desktop token must reach those read-only routes
  // (previously only the admin token could, pushing operators to share it).
  if (m === 'GET' && (pathname === '/' || pathname === '/health' || pathname === '/v1/health' || pathname === '/api/health')) return false;
  if (m === 'GET' && (pathname === '/v1/models' || pathname === '/api/v1/models')) return false;
  // Inference.
  if (m === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/api/v1/chat/completions')) return false;
  if (m === 'POST' && (pathname === '/v1/images/generations' || pathname === '/api/v1/images/generations')) return false;
  if (m === 'POST' && (pathname === '/v1/route-explain' || pathname === '/api/v1/route-explain')) return false;
  if (m === 'POST' && (pathname === '/v1/messages' || pathname === '/api/v1/messages')) return false;
  // Audit L19: the chat token may create (POST) and retrieve (GET) a
  // stored response, but DELETE /v1/responses/:id destroys stored
  // state and requires the admin token — previously any method on
  // /v1/responses* was non-admin.
  if (m === 'POST' && (pathname === '/v1/responses' || pathname === '/api/v1/responses')) return false;
  if (
    m === 'GET' &&
    (pathname.startsWith('/v1/responses/') || pathname.startsWith('/api/v1/responses/'))
  ) return false;
  if (m === 'POST' && (pathname === '/v1/embeddings' || pathname === '/api/v1/embeddings')) return false;
  if (m === 'POST' && (pathname === '/v1/audio/transcriptions' || pathname === '/api/v1/audio/transcriptions')) return false;
  if (m === 'POST' && (pathname === '/v1/audio/speech' || pathname === '/api/v1/audio/speech')) return false;
  if (m === 'POST' && (pathname === '/v1/rerank' || pathname === '/api/v1/rerank')) return false;
  // Read-only paperclip discovery + pure inference helpers.
  if (m === 'GET' && (pathname === '/v1/paperclip/whoami' || pathname === '/api/v1/paperclip/whoami')) return false;
  if (m === 'GET' && (pathname === '/v1/paperclip/capabilities' || pathname === '/api/v1/paperclip/capabilities')) return false;
  if (m === 'POST' && (pathname === '/v1/paperclip/classify' || pathname === '/api/v1/paperclip/classify')) return false;
  if (m === 'POST' && (pathname === '/v1/paperclip/recommend-assignee' || pathname === '/api/v1/paperclip/recommend-assignee')) return false;
  return true;
}

/** Config validation failures are client errors (400), not server errors. */
function badDesktopConfig(message: string): Error {
  const e: any = new Error(message);
  e.statusCode = 400;
  e.code = 'invalid_config';
  return e;
}

const DESKTOP_UPSTREAM_KNOWN_FIELDS = new Set([
  'id', 'name', 'type', 'endpoint', 'apiKey', 'priority', 'models',
  'costPer1kTokens', 'cacheReadMultiplier', 'cacheWriteMultiplier',
  'tier', 'tierName', 'maxComplexityScore', 'maxContextTokens',
  'maxParallelRequests', 'monthlySpendLimit', 'latencyMs', 'capabilities',
  'antigravity', 'codex', 'claudeCode', 'organization', 'harness',
  'disaggregation', 'confidential', 'quantization', 'fabric', 'crs',
  'vectorcraft', 'artcraft', 'attentionKernel', 'ramalama', 'comfyui',
  'audio', 'vllmRecipe', 'vllmOffload', 'llamacpp', 'eluvixPeer', 'supportsStructuredOutputs',
]);

/**
 * Hunt-3 C-L18: schema-validate one upstream entry from POST /api/config.
 * Rejects null/non-object entries, missing identity fields, non-numeric
 * priority, non-string model lists, and unknown fields (a typo'd key
 * previously sailed into the stored config and broke compilation later).
 */
export function validateDesktopUpstreamEntry(entry: unknown): void {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw badDesktopConfig('each upstream must be an object');
  }
  const u = entry as Record<string, unknown>;
  for (const field of ['id', 'name', 'type', 'endpoint']) {
    if (typeof u[field] !== 'string' || !(u[field] as string).trim()) {
      throw badDesktopConfig(`upstream.${field} must be a non-empty string`);
    }
  }
  if (u.priority !== undefined && (typeof u.priority !== 'number' || !Number.isFinite(u.priority))) {
    throw badDesktopConfig('upstream.priority must be a finite number');
  }
  if (u.models !== undefined) {
    if (!Array.isArray(u.models) || u.models.some((m) => typeof m !== 'string')) {
      throw badDesktopConfig('upstream.models must be an array of strings');
    }
  }
  for (const key of Object.keys(u)) {
    if (!DESKTOP_UPSTREAM_KNOWN_FIELDS.has(key)) {
      throw badDesktopConfig(`upstream has unknown field "${key}"`);
    }
  }
}

function isDesktopPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Hunt-3 C-L18: deep-merge a partial config over the current one. Plain
 * objects merge key-by-key (so a partial nested section keeps stored
 * sub-keys); arrays and scalars replace wholesale.
 */
export function deepMergeDesktopConfig(
  current: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (isDesktopPlainObject(value) && isDesktopPlainObject(out[key])) {
      out[key] = deepMergeDesktopConfig(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export class DesktopRouterServer extends EventEmitter {
  private server: net.Server | http.Server | https.Server | null = null;
  private router: Eluvix;
  private providerAgent: EluvixProviderAgent;
  private config: RouterConfig;
  private port: number;
  private tlsCerts: TlsCertificates | null = null;
  private isHttps: boolean = false;
  private desktopToken: string;
  private desktopTokenFile: string;
  private desktopAdminToken: string;
  private desktopAdminTokenFile: string;
  // L-8: per-IP rate limiting (loopback-only server, so in practice one
  // peer, but a local process must not be able to hammer the server or
  // brute-force tokens at full speed). Two buckets: all requests
  // (600/min) and failed-auth attempts (60/min, stricter).
  private rateLimitWindows = new Map<string, { count: number; resetAt: number }>();
  private failedAuthWindows = new Map<string, { count: number; resetAt: number }>();

  private checkRateLimit(
    windows: Map<string, { count: number; resetAt: number }>,
    key: string,
    limit: number,
    windowMs: number
  ): boolean {
    const now = Date.now();
    const entry = windows.get(key);
    if (!entry || entry.resetAt <= now) {
      windows.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  }

  private setSecurityHeaders(res: ServerResponse): void {
    // L-8: security headers on every response. The renderer is a local
    // file:// page with its own CSP meta tag; these headers cover API
    // responses consumed by other local clients.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // HSTS is meaningful only over HTTPS, but sending it on the HTTP
    // loopback server is harmless and covers the mkcert-HTTPS case.
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  }

  /** L-9: map an internal error to a safe client-facing message. */
  private safeErrorMessage(err: any, fallback: string): string {
    // Allowlist: only errors that are already user-facing validation
    // messages (statusCode-bearing, or our own explicit messages) pass
    // through. Anything else — fs errors with absolute paths, upstream
    // text, Node internals — becomes a generic message with a
    // server-side correlation id logged by the caller.
    if (err && typeof err.statusCode === 'number') return err.message || fallback;
    if (err && typeof err.code === 'string' && err.code === 'invalid_json') return err.message || fallback;
    return fallback;
  }

  constructor(port = 3001) {
    super();
    this.port = port;

    // Per-install API token (audit C-1, decision D1): every route on this
    // server requires it. It is generated on first run into a 0o600 file
    // in the config dir; the renderer receives it from the main process
    // over IPC, and local CLI tools read the file — it is never served
    // over this HTTP API itself.
    const desktopToken = getOrCreateDesktopToken();
    this.desktopToken = desktopToken.token;
    this.desktopTokenFile = desktopToken.tokenFile;

    // Hunt-3 C-M9: the admin token is a second per-install token with the
    // same 0o600 discipline. The chat token above is least-privilege
    // (inference + read-only discovery); the admin token is required for
    // config, provider, keys, export, webhook, MCP and eval routes.
    const desktopAdminToken = getOrCreateDesktopAdminToken();
    this.desktopAdminToken = desktopAdminToken.token;
    this.desktopAdminTokenFile = desktopAdminToken.tokenFile;

    // Default configuration with Billama as a first-class citizen alongside local engines
    this.config = {
      fallbackStrategy: 'priority',
      upstreams: [
        {
          id: 'vllm',
          name: 'Local vLLM',
          type: 'vllm',
          endpoint: 'http://localhost:8000',
          priority: 25,
          models: ['meta-llama/Llama-3-8b', 'meta-llama/Llama-3-70b']
        },
        {
          id: 'vllm-sr',
          name: 'Local vLLM-sr',
          type: 'vllm-sr',
          endpoint: 'http://localhost:8001',
          priority: 22,
          models: ['meta-llama/Llama-3-8b-instruct', 'mistralai/Mistral-7B-v0.1']
        },
        {
          id: 'ollama',
          name: 'Local Ollama',
          type: 'ollama',
          endpoint: 'http://localhost:11434',
          priority: 20,
          models: ['llama3', 'llama3.1', 'qwen2.5-coder', 'mistral']
        },
        {
          id: 'ramalama',
          name: 'Local RamaLama OCI',
          type: 'ramalama',
          endpoint: 'http://localhost:8080',
          priority: 19,
          models: ['llama3.2:latest', 'qwen2.5-coder:7b']
        },
        {
          id: 'lemonade',
          name: 'Lemonade Router',
          type: 'lemonade',
          endpoint: 'http://localhost:13305',
          priority: 18,
          models: ['llama3.2-1b-FLM', 'Qwen3.5-4B-MTP-GGUF']
        },
        {
          id: 'comfyui',
          name: 'Local ComfyUI Studio',
          type: 'comfyui',
          endpoint: 'http://localhost:8188',
          priority: 16,
          models: ['flux1-dev-fp8.safetensors', '*'],
          comfyui: {
            workflowPreset: 'flux-txt2img',
            vramMode: 'lowvram'
          }
        },
        {
          id: 'audio-voice',
          name: 'Local Sovereign Audio (Whisper + Kokoro)',
          type: 'audio',
          endpoint: 'http://localhost:8005',
          priority: 16,
          models: ['Systran/faster-whisper-large-v3-turbo', 'kokoro', 'whisper-1', 'tts-1'],
          audio: {
            mode: 'both',
            sttBackend: 'speaches',
            ttsBackend: 'kokoro',
            ttsEndpoint: 'http://localhost:8880',
            defaultVoice: 'af_heart',
            responseFormat: 'mp3',
            scrubTranscriptPii: true
          }
        },
        {
          id: 'switchyard',
          name: 'Local Switchyard Node',
          type: 'switchyard',
          endpoint: 'http://localhost:8090',
          priority: 15,
          models: ['deepseek-ai/deepseek-coder-6.7b', 'codellama/CodeLlama-7b-hf']
        },
        {
          id: 'billama-cloud',
          name: 'Billama Cloud (Recommended)',
          type: 'billama',
          endpoint: 'https://api.billama.dev',
          apiKey: process.env.BILLAMA_API_KEY || '',
          priority: 10,
          models: ['*'] // Universal fallback
        },
        {
          id: 'openai-direct',
          name: 'OpenAI Direct (Optional)',
          type: 'openai-compatible',
          endpoint: 'https://api.openai.com',
          apiKey: process.env.OPENAI_API_KEY || '',
          priority: 5,
          models: ['gpt-4o', 'gpt-4o-mini', 'o1-preview']
        }
      ]
    };

    this.router = new Eluvix(this.config);
    this.providerAgent = new EluvixProviderAgent();

    this.providerAgent.on('status-changed', (status) => {
      this.emit('provider-status-changed', status);
    });
    this.providerAgent.on('preempted', (info) => {
      this.emit('provider-status-changed', { status: 'STANDBY', ...info });
    });
    this.providerAgent.on('resumed', () => {
      this.emit('provider-status-changed', { status: 'ONLINE' });
    });
    this.providerAgent.on('job-completed', (job) => {
      this.emit('provider-job-completed', job);
    });
  }

  public getProviderAgent(): EluvixProviderAgent {
    return this.providerAgent;
  }

  /** The per-install API token. Main-process/IPC use only — never routed. */
  public getDesktopToken(): string {
    return this.desktopToken;
  }

  /** Path of the 0o600 token file, for the startup banner and CLI docs. */
  public getDesktopTokenFile(): string {
    return this.desktopTokenFile;
  }

  /** The per-install ADMIN token (hunt-3 C-M9). Main-process/IPC use only — never routed. */
  public getDesktopAdminToken(): string {
    return this.desktopAdminToken;
  }

  /** Path of the 0o600 admin token file, for the startup banner. */
  public getDesktopAdminTokenFile(): string {
    return this.desktopAdminTokenFile;
  }

  public async getProviderStatus() {
    return await this.providerAgent.getStatus();
  }

  public async toggleProvider(enabled: boolean) {
    return await this.providerAgent.setEnabled(enabled);
  }

  public updateProviderConfig(config: any) {
    this.providerAgent.updateConfig(config);
    // Hunt-3 C-M10: the node token is a bearer credential for the
    // marketplace — never return its value to an HTTP client.
    return redactProviderSettings(getProviderSettings());
  }

  public async runProviderBenchmark(model?: string) {
    return await this.providerAgent.runBenchmark(model);
  }

  public getConfig(): RouterConfig {
    return this.config;
  }

  public updateConfig(newConfig: Partial<RouterConfig>) {
    if (!newConfig || typeof newConfig !== 'object' || Array.isArray(newConfig)) {
      throw badDesktopConfig('config must be an object');
    }
    if (newConfig.upstreams !== undefined) {
      if (!Array.isArray(newConfig.upstreams)) {
        throw badDesktopConfig('upstreams must be an array');
      }
      // Hunt-3 C-L18: validate each upstream entry — a bare [null] used to
      // be stored and then crash every later config read/compile.
      for (const u of newConfig.upstreams as unknown[]) {
        validateDesktopUpstreamEntry(u);
      }
    }
    // Construct first, then swap: if the Eluvix constructor throws on the
    // merged config, the old config/router pair stays intact instead of
    // leaving config updated while the router still serves the old one.
    // Hunt-3 C-L18: deep-merge nested sections — a partial {memory: {...}}
    // used to replace the whole stored section wholesale.
    const nextConfig = deepMergeDesktopConfig(
      this.config as unknown as Record<string, unknown>,
      newConfig as unknown as Record<string, unknown>
    ) as unknown as RouterConfig;
    const nextRouter = new Eluvix(nextConfig);
    this.config = nextConfig;
    this.router = nextRouter;
    this.emit('config-updated', this.config);
  }

  public async detectModels(targetUpstream: UpstreamConfig, timeoutMs = 5000): Promise<string[]> {
    return detectUpstreamModels(targetUpstream, timeoutMs);
  }

  public async detectAllModels(timeoutMs = 5000): Promise<Record<string, string[]>> {
    return this.router.detectAllModels(timeoutMs);
  }

  public start(): Promise<number> {
    return new Promise((resolve, reject) => {
      // Check if mkcert generated or can generate a certificate for local HTTPS
      this.tlsCerts = getOrCreateLocalCert(['localhost', '127.0.0.1', '::1', 'eluvix.local']);
      if (this.tlsCerts) {
        this.isHttps = true;
        this.server = https.createServer(
          { key: this.tlsCerts.key, cert: this.tlsCerts.cert },
          (req, res) => this.handleRequest(req, res)
        );
      } else {
        // L-10: TLS silently degrading to plain HTTP used to be only a
        // console line. Log loudly, and surface it in the renderer via
        // get-server-status (see renderer/app.js): the server is
        // loopback-only, but the operator should know traffic is
        // unencrypted. mkcert -install also mutates the system trust
        // store as a side effect of starting the app (see
        // router-core tls.ts); that is documented there.
        this.isHttps = false;
        console.warn('[Eluvix Desktop] WARNING: TLS DISABLED — mkcert is not installed or cert generation failed, so the local server is plain HTTP on loopback. Install mkcert (https://github.com/FiloSottile/mkcert) for local HTTPS.');
        this.server = http.createServer((req, res) => this.handleRequest(req, res));
      }

      // start()'s promise resolves only from this callback, so EVERY listen
      // attempt — including EADDRINUSE retries — must carry it. A bare
      // retry listen() binds the new port but leaves the promise pending
      // forever: no window is created and no error is surfaced.
      const onListening = () => {
        const protocol = this.isHttps ? 'https' : 'http';
        console.log(`[Eluvix Desktop] Server listening on ${protocol}://127.0.0.1:${this.port} (TLS: ${this.isHttps ? 'Enabled via mkcert' : 'Disabled'})`);
        console.log(`[Eluvix Desktop] API token file: ${this.desktopTokenFile} (send it as the '${DESKTOP_TOKEN_HEADER}' header or 'Authorization: Bearer <token>')`);
        console.log(`[Eluvix Desktop] Admin token file: ${this.desktopAdminTokenFile} (chat token cannot use admin routes; the admin token works everywhere)`);
        resolve(this.port);
      };

      this.server.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          console.warn(`Port ${this.port} is in use, trying next port ${this.port + 1}...`);
          this.port += 1;
          this.server?.removeListener('listening', onListening);
          this.server?.listen(this.port, '127.0.0.1', onListening);
        } else {
          reject(err);
        }
      });

      this.server.listen(this.port, '127.0.0.1', onListening);
    });
  }

  public stop(): Promise<void> {
    this.providerAgent.stop();
    return new Promise((resolve) => {
      if (this.server) {
        const s = this.server;
        this.server = null;
        s.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  public getPort(): number {
    return this.port;
  }

  public getIsHttps(): boolean {
    return this.isHttps;
  }

  public getBaseUrl(): string {
    const protocol = this.isHttps ? 'https' : 'http';
    return `${protocol}://127.0.0.1:${this.port}`;
  }

  private setCorsHeaders(req: IncomingMessage, res: ServerResponse) {
    const origin = req.headers.origin;
    if (!origin) return;
    // Reflect only trusted local origins. The opaque 'null' origin (the
    // file:// renderer's fetches) is reflected so its preflights succeed —
    // reflection grants nothing by itself: every actual request still has
    // to present the desktop token. Arbitrary *.local names are NOT
    // reflected anymore (audit H-12: any LAN device can claim one).
    if (origin === 'null' || isTrustedLocalOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
      res.setHeader(
        'Access-Control-Allow-Headers',
        `Content-Type, Authorization, x-api-key, ${DESKTOP_TOKEN_HEADER}`
      );
      res.setHeader('Vary', 'Origin');
    }
  }

  private rejectJson(res: ServerResponse, status: number, message: string, code: string) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message, type: 'invalid_request_error', code } }));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse) {
    // L-8: security headers on every response, set before any handler
    // writes (writeHead merges with headers set via setHeader).
    this.setSecurityHeaders(res);
    const peerIp = req.socket?.remoteAddress || 'unknown';
    // L-8: rate-limit all requests per peer IP before any auth work.
    if (!this.checkRateLimit(this.rateLimitWindows, peerIp, 600, 60_000)) {
      this.rejectJson(res, 429, 'Too many requests. Slow down and retry.', 'rate_limited');
      return;
    }
    // 1. Host allowlist — defeats DNS rebinding regardless of any other
    //    header: a rebound attacker hostname is not a local host (audit
    //    C-1/H-12).
    if (!isAllowedLocalHost(req.headers.host)) {
      this.rejectJson(res, 403, 'Host not allowed.', 'forbidden_host');
      return;
    }

    // 2. Preflight: answer only for trusted local origins (plus the
    //    renderer's opaque 'null'); anything else is rejected, not
    //    merely left unreflected.
    if (req.method === 'OPTIONS') {
      const origin = req.headers.origin;
      if (origin && origin !== 'null' && !isTrustedLocalOrigin(origin)) {
        this.rejectJson(res, 403, 'Cross-Origin requests from untrusted origins are blocked.', 'unauthorized_origin');
        return;
      }
      this.setCorsHeaders(req, res);
      res.writeHead(204);
      res.end();
      return;
    }

    // 3. Origin rejection, mirroring the Next.js middleware: a present
    //    Origin that is not a trusted local origin is blocked before any
    //    handler runs. 'null' (the file:// renderer, sandboxed frames) is
    //    not rejected here — those requests still have to pass the token
    //    check below, which a drive-by page cannot satisfy.
    const origin = req.headers.origin;
    if (origin && origin !== 'null' && !isTrustedLocalOrigin(origin)) {
      this.rejectJson(res, 403, 'Cross-Origin requests from untrusted origins are blocked.', 'unauthorized_origin');
      return;
    }
    this.setCorsHeaders(req, res);

    // 4. Token auth on EVERY route (audit C-1/H-12/H-13): no route —
    //    config, provider, detect-models, chat, health — is reachable
    //    without a per-install token. Hunt-3 C-M9: either token passes
    //    this step; the chat token is then scoped to inference routes
    //    below, and the admin token works everywhere.
    const providedToken = extractDesktopToken(req.headers);
    const isAdminToken = !!providedToken && desktopTokenEquals(providedToken, this.desktopAdminToken);
    const isChatToken = !!providedToken && desktopTokenEquals(providedToken, this.desktopToken);
    if (!isAdminToken && !isChatToken) {
      // L-8: failed-auth attempts are rate-limited separately and
      // logged (previously there was no failed-auth logging at all).
      if (!this.checkRateLimit(this.failedAuthWindows, peerIp, 60, 60_000)) {
        this.rejectJson(res, 429, 'Too many failed authentication attempts. Slow down and retry.', 'rate_limited');
        return;
      }
      console.warn(`[Eluvix Desktop] Failed desktop token auth from ${peerIp} for ${req.method} ${req.url || '/'}`);
      this.rejectJson(res, 401, 'Missing or invalid desktop API token.', 'invalid_api_key');
      return;
    }

    const baseUrl = this.getBaseUrl();
    const url = new URL(req.url || '/', baseUrl);
    const pathname = url.pathname;

    // 4b. Chat-token scope (hunt-3 C-M9): a chat credential that reaches
    // an admin route gets 403, not the route's own response.
    if (isChatToken && !isAdminToken && isDesktopAdminRoute(pathname, req.method || 'GET')) {
      this.rejectJson(res, 403, 'The chat token cannot access admin routes. Use the admin token.', 'insufficient_scope');
      return;
    }

    try {
      // Health / Status check
      if (
        pathname === '/' ||
        pathname === '/health' ||
        pathname === '/v1/health' ||
        pathname === '/api/health'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          service: 'Eluvix Desktop Proxy',
          port: this.port,
          tls: this.isHttps,
          openAiEndpoint: `${baseUrl}/v1`,
          activeUpstreams: this.config.upstreams.map(u => ({ id: u.id, name: u.name, type: u.type, priority: u.priority }))
        }));
        return;
      }

      // Models list (OpenAI-compatible)
      if ((pathname === '/v1/models' || pathname === '/api/v1/models') && req.method === 'GET') {
        const upstreams = this.router.getUpstreams();
        const modelSet = new Set<string>();
        // 'auto' is a routable model id (the router resolves it to a
        // concrete upstream model); list it like the Next.js gateway does.
        modelSet.add('auto');
        for (const vm of PAPERCLIP_VIRTUAL_MODELS) {
          modelSet.add(vm.id);
        }
        upstreams.forEach(u => {
          u.models.forEach(m => {
            if (m !== '*') modelSet.add(m);
          });
        });

        const models = Array.from(modelSet).map(m => ({
          id: m,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'eluvix'
        }));

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: models }));
        return;
      }

      // Configuration endpoints for desktop GUI
      if (pathname === '/api/config' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(this.config));
        return;
      }

      if (pathname === '/api/config' && req.method === 'POST') {
        const bodyStr = await this.readBody(req);
        const newConfig = this.parseJsonBody(bodyStr);
        this.updateConfig(newConfig);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', config: this.config }));
        return;
      }

      // Model detection endpoint for desktop GUI
      if (pathname === '/api/detect-models' && req.method === 'POST') {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);

        if (body.all) {
          const detectedMap = await this.router.detectAllModels(5000);
          this.config.upstreams.forEach(u => {
            if (detectedMap[u.id] && detectedMap[u.id].length > 0) {
              u.models = detectedMap[u.id];
            }
          });
          this.router = new Eluvix(this.config);
          this.emit('config-updated', this.config);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, detected: detectedMap, config: this.config }));
          return;
        }

        let targetUpstream = this.config.upstreams.find(u => u.id === body.id);
        if (!targetUpstream && body.endpoint) {
          const endpointGuard = await validateUpstreamHttpEndpoint(String(body.endpoint), {
            allowLoopbackAndLan: true
          });
          if (!endpointGuard.ok) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                success: false,
                error: endpointGuard.reason || 'Blocked unsafe endpoint URL',
                code: 'ssrf_blocked'
              })
            );
            return;
          }
          targetUpstream = {
            id: body.id || 'custom-detect',
            name: body.name || 'Custom Node',
            type: body.type || 'openai-compatible',
            endpoint: body.endpoint,
            apiKey: body.apiKey,
            priority: 1,
            models: []
          };
        }

        if (!targetUpstream) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Upstream not found' }));
          return;
        }

        if (
          targetUpstream.endpoint &&
          !targetUpstream.endpoint.startsWith('cli://') &&
          !targetUpstream.endpoint.startsWith('acp://')
        ) {
          const targetGuard = await validateUpstreamHttpEndpoint(targetUpstream.endpoint, {
            allowLoopbackAndLan: true
          });
          if (!targetGuard.ok) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                success: false,
                error: targetGuard.reason || 'Blocked unsafe upstream endpoint',
                code: 'ssrf_blocked'
              })
            );
            return;
          }
        }

        const detected = await detectUpstreamModels(targetUpstream, 5000);
        if (detected.length > 0 && targetUpstream.id !== 'custom-detect') {
          targetUpstream.models = detected;
          this.router = new Eluvix(this.config);
          this.emit('config-updated', this.config);
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          id: targetUpstream.id,
          models: detected,
          count: detected.length,
          message: detected.length > 0
            ? `Successfully detected ${detected.length} model(s).`
            : `No models detected at ${targetUpstream.endpoint}. Make sure the server is running.`
        }));
        return;
      }

      // Provider API endpoints for GUI and external tools
      if (pathname === '/api/provider/status' && req.method === 'GET') {
        const status = await this.providerAgent.getStatus();
        // Hunt-3 C-M10: node_token never leaves the process.
        const settings = redactProviderSettings(getProviderSettings());
        const recentJobs = getProviderJobLogs(15);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, status, settings, recentJobs }));
        return;
      }

      if (pathname === '/api/provider/toggle' && req.method === 'POST') {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        const status = await this.providerAgent.setEnabled(Boolean(body.enabled));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, status }));
        return;
      }

      if (pathname === '/api/provider/config' && req.method === 'POST') {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        this.providerAgent.updateConfig(body);
        const status = await this.providerAgent.getStatus();
        // Hunt-3 C-M10: node_token never leaves the process.
        const settings = redactProviderSettings(getProviderSettings());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, status, settings }));
        return;
      }

      if (pathname === '/api/provider/benchmark' && req.method === 'POST') {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        const result = await this.providerAgent.runBenchmark(body.model);
        const status = await this.providerAgent.getStatus();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, result, status }));
        return;
      }

      // Chat completions proxy (OpenAI-compatible)
      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        // Consumer Zero-Lag Preemption: pause provider compute for 30s
        this.providerAgent.notifyConsumerActive(30000);

        const startTime = Date.now();
        const bodyStr = await this.readBody(req);
        const chatReq: ChatRequest = this.parseJsonBody(bodyStr);

        let chosenUpstreamName = 'unknown';
        // chatReq.model is optional (the router defaults it); an absent
        // model can only match wildcard upstreams in this label pre-filter,
        // exactly as before.
        const targetUpstreams = this.config.upstreams.filter(u =>
          (chatReq.model !== undefined && u.models.includes(chatReq.model)) || u.models.includes('*')
        );
        if (targetUpstreams.length > 0) {
          chosenUpstreamName = targetUpstreams[0].name;
        }

        // The desktop app is a single-user local app: its callers share
        // the owner's 'default' identity partition, passed explicitly.
        const abortController = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort(new DOMException('Client closed connection', 'AbortError'));
          }
        });
        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);
        const pcCfg = this.router.getConfig()?.integrations?.paperclip;
        const paperclip = await parseVerifiedPaperclipRequestAsync(req.headers, {
          config: pcCfg,
          isAdminOrSessionCaller: true,
          isLoopbackCaller: isLoopbackRemoteAddress(req.socket?.remoteAddress),
          bodyPaperclip: (chatReq as any).paperclip,
        });
        const effectiveHops = mergeEffectiveHops(hops, paperclip);
        const bypassHeader = req.headers['x-eluvix-cache-bypass'];
        const bypassVal = (Array.isArray(bypassHeader) ? bypassHeader[0] : bypassHeader || '')
          .trim()
          .toLowerCase();
        const cacheControlHeader = req.headers['cache-control'];
        const cacheControlVal = String(
          Array.isArray(cacheControlHeader) ? cacheControlHeader[0] : cacheControlHeader || ''
        )
          .toLowerCase()
          .split(',')
          .map((s: string) => s.trim());
        const bypassCache =
          bypassVal === '1' ||
          bypassVal === 'true' ||
          bypassVal === 'yes' ||
          cacheControlVal.includes('no-store');
        const skipMemoryHeader = req.headers['x-eluvix-skip-memory'];
        const skipMemoryVal = (
          Array.isArray(skipMemoryHeader) ? skipMemoryHeader[0] : skipMemoryHeader || ''
        )
          .trim()
          .toLowerCase();
        const skipMemory =
          skipMemoryVal === '1' || skipMemoryVal === 'true' || skipMemoryVal === 'yes';

        const upstreamResponse = await (async () => {
          try {
            const personaHeader = req.headers['x-eluvix-persona'];
            return await this.router.routeChatCompletion(chatReq, {
              signal: abortController.signal,
              persona: Array.isArray(personaHeader) ? personaHeader[0] : personaHeader,
              scope: { userId: 'default', origin: 'client', scopes: ['*'] },
              hops: effectiveHops,
              paperclip,
              bypassCache,
              skipMemory,
            });
          } catch (err: any) {
            // Hunt-3 C-L22: a failed chat used to emit no request log at
            // all — the failure was invisible in the renderer's request
            // feed and in spend accounting. Log the failure with the
            // status the caller will see, then rethrow so the outer
            // catch still returns the error response.
            this.emit('request-logged', {
              id: `req-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
              timestamp: new Date().toLocaleTimeString(),
              model: chatReq.model || 'auto',
              upstream: chosenUpstreamName,
              status: typeof err?.statusCode === 'number' ? err.statusCode : 500,
              durationMs: Date.now() - startTime,
              streaming: Boolean(chatReq.stream),
            } satisfies RequestLog);
            throw err;
          }
        })();
        const durationMs = Date.now() - startTime;
        const actualUpstream = upstreamResponse.headers.get('x-eluvix-upstream') || chosenUpstreamName;

        const logEntry: RequestLog = {
          id: `req-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          timestamp: new Date().toLocaleTimeString(),
          model: chatReq.model || 'auto',
          upstream: actualUpstream,
          status: upstreamResponse.status,
          durationMs,
          streaming: Boolean(chatReq.stream)
        };
        this.emit('request-logged', logEntry);

        const forwardedHeaders: Record<string, string> = {};
        upstreamResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });

        const contentType = upstreamResponse.headers.get('content-type') || '';
        const isSse = contentType.includes('text/event-stream');

        if (chatReq.stream && upstreamResponse.body && isSse) {
          res.writeHead(upstreamResponse.status, {
            ...forwardedHeaders,
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
          });

          const reader = upstreamResponse.body.getReader();
          let closed = false;
          req.on('close', () => {
            closed = true;
            try { reader.cancel(); } catch {}
          });
          try {
            while (!closed) {
              const { done, value } = await reader.read();
              if (done || closed) break;
              res.write(value);
            }
          } finally {
            try { reader.releaseLock(); } catch {}
            if (!closed && !res.writableEnded) res.end();
          }
          return;
        }

        const data = await upstreamResponse.json().catch(() => ({}));
        const costHdr = upstreamResponse.headers.get('x-eluvix-cost-usd');
        if (data && typeof data === 'object' && costHdr !== null) {
          const parsedCost = Number(costHdr);
          if (Number.isFinite(parsedCost)) {
            if (data.usage && typeof data.usage === 'object') {
              if (data.usage.cost === undefined) data.usage.cost = parsedCost;
            } else if (paperclip?.runId) {
              const estPrompt = parseInt(upstreamResponse.headers.get('x-eluvix-tokens') || '0', 10) || 0;
              const contentStr = String(data.choices?.[0]?.message?.content || '');
              const estCompletion = Math.max(1, Math.ceil(contentStr.length / 4));
              data.usage = {
                prompt_tokens: estPrompt,
                completion_tokens: estCompletion,
                total_tokens: estPrompt + estCompletion,
                cost: parsedCost,
              };
            }
          }
        }
        // Streaming was requested but the upstream answered JSON (not SSE):
        // synthesize OpenAI SSE chunks instead of returning JSON to a
        // client parsing an event stream. Error responses keep their JSON
        // shape and status — synthesis is success-only.
        if (chatReq.stream && upstreamResponse.ok) {
          const sse = synthesizeChatCompletionSse(data, chatReq.model || 'auto', {
            includeUsageEstimate:
              chatReq.stream_options?.include_usage === true || Boolean(paperclip?.runId),
            estimatedPromptTokens:
              parseInt(upstreamResponse.headers.get('x-eluvix-tokens') || '0', 10) || 0,
            costUsd: costHdr !== null ? Number(costHdr) : NaN,
          });
          res.writeHead(upstreamResponse.status, {
            ...forwardedHeaders,
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.end(sse);
          return;
        }
        res.writeHead(upstreamResponse.status, {
          ...forwardedHeaders,
          'Content-Type': 'application/json'
        });
        res.end(JSON.stringify(data));
        return;
      }

      // OpenAI-compatible Image & Media Generation (`/v1/images/generations`)
      if (
        (pathname === '/v1/images/generations' || pathname === '/api/v1/images/generations') &&
        req.method === 'POST'
      ) {
        this.providerAgent.notifyConsumerActive(30000);
        const startTime = Date.now();
        const bodyStr = await this.readBody(req);
        const imgReq = this.parseJsonBody(bodyStr);

        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);

        const abortController = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort(new DOMException('Client closed connection', 'AbortError'));
          }
        });

        const imgResponse = await this.router.routeImageGeneration(imgReq, {
          signal: abortController.signal,
          hops
        });
        const durationMs = Date.now() - startTime;
        const actualUpstream = imgResponse.headers.get('x-eluvix-upstream') || 'ComfyUI';
        const servedModel = imgResponse.headers.get('x-eluvix-model') || imgReq.model || 'comfyui-diffusion';

        const logEntry: RequestLog = {
          id: `img-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          timestamp: new Date().toLocaleTimeString(),
          model: servedModel,
          upstream: actualUpstream,
          status: imgResponse.status,
          durationMs,
          streaming: false
        };
        this.emit('request-logged', logEntry);

        const forwardedHeaders: Record<string, string> = {};
        imgResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });

        const payload = await imgResponse.json().catch(() => ({}));
        res.writeHead(imgResponse.status, {
          ...forwardedHeaders,
          'Content-Type': 'application/json'
        });
        res.end(JSON.stringify(payload));
        return;
      }

      // Deterministic Non-Executing Route Explain (`/v1/route-explain`)
      if (
        (pathname === '/v1/route-explain' || pathname === '/api/v1/route-explain') &&
        req.method === 'POST'
      ) {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          this.rejectJson(res, 400, 'Request must include a non-empty messages array.', 'missing_required_parameter');
          return;
        }

        const activeRouter =
          body.configOverride && Array.isArray(body.configOverride.upstreams)
            ? new Eluvix(body.configOverride as RouterConfig)
            : this.router;

        const rawExplainHops = req.headers['x-eluvix-hops'];
        const explainHopsHdr = Array.isArray(rawExplainHops) ? rawExplainHops[0] : rawExplainHops;
        const baseExplainHops = Math.max(
          0,
          Number.isFinite(Number(body.hops))
            ? Number(body.hops)
            : parseInt(explainHopsHdr || '0', 10) || 0
        );
        const explainPcCfg = activeRouter.getConfig()?.integrations?.paperclip;
        const explainPaperclip = await parseVerifiedPaperclipRequestAsync(req.headers, {
          config: explainPcCfg,
          isAdminOrSessionCaller: true,
          isLoopbackCaller: isLoopbackRemoteAddress(req.socket?.remoteAddress),
          bodyPaperclip: body.paperclip,
        });
        const effectiveExplainHops = mergeEffectiveHops(baseExplainHops, explainPaperclip);

        const explanation = activeRouter.explainRoute(
          {
            model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
            messages: body.messages,
            tools: Array.isArray(body.tools) ? body.tools : undefined,
            confidentialPolicy: body.confidentialPolicy,
            quantizationPolicy: body.quantizationPolicy,
            fabricPolicy: body.fabricPolicy,
            crsPolicy: body.crsPolicy,
            attentionPolicy: body.attentionPolicy,
            metadata: body.metadata
          },
          {
            scope: { userId: 'default', origin: body.origin === 'harness' ? 'harness' : 'client' },
            hops: effectiveExplainHops,
            memoryTainted: Boolean(body.memoryTainted),
            memoryTokens: typeof body.memoryTokens === 'number' ? body.memoryTokens : 0,
            paperclip: explainPaperclip,
          }
        );

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(explanation));
        return;
      }

      // Anthropic Messages Wire Protocol (`/v1/messages` & `/api/v1/messages`)
      if (
        (pathname === '/v1/messages' || pathname === '/api/v1/messages') &&
        req.method === 'POST'
      ) {
        this.providerAgent.notifyConsumerActive(30000);
        const startTime = Date.now();
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);

        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: "Missing required parameter: 'messages' must be a non-empty array."
              }
            })
          );
          return;
        }

        const requestedModel =
          typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'claude-3-7-sonnet';
        const chatReq = anthropicToOpenAiChatRequest({ ...body, model: requestedModel }) as unknown as ChatRequest;
        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);
        const pcCfg = this.router.getConfig()?.integrations?.paperclip;
        const paperclip = await parseVerifiedPaperclipRequestAsync(req.headers, {
          config: pcCfg,
          isAdminOrSessionCaller: true,
          isLoopbackCaller: isLoopbackRemoteAddress(req.socket?.remoteAddress),
          bodyPaperclip: body.paperclip,
        });
        const effectiveHops = mergeEffectiveHops(hops, paperclip);

        const abortController = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort(new DOMException('Client closed connection', 'AbortError'));
          }
        });

        const upstreamResponse = await (async () => {
          try {
            return await this.router.routeChatCompletion(chatReq, {
              signal: abortController.signal,
              scope: { userId: 'default', origin: 'client' },
              hops: effectiveHops,
              paperclip,
            });
          } catch (err: any) {
            // Hunt-3 C-L22 (same gap as /v1/chat/completions): log the
            // failure, then rethrow so the outer catch returns the error.
            this.emit('request-logged', {
              id: `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
              timestamp: new Date().toLocaleTimeString(),
              model: requestedModel,
              upstream: 'unknown',
              status: typeof err?.statusCode === 'number' ? err.statusCode : 500,
              durationMs: Date.now() - startTime,
              streaming: Boolean(chatReq.stream),
            } satisfies RequestLog);
            throw err;
          }
        })();
        const durationMs = Date.now() - startTime;
        const actualUpstream = upstreamResponse.headers.get('x-eluvix-upstream') || 'unknown';

        this.emit('request-logged', {
          id: `msg-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          timestamp: new Date().toLocaleTimeString(),
          model: requestedModel,
          upstream: actualUpstream,
          status: upstreamResponse.status,
          durationMs,
          streaming: Boolean(chatReq.stream)
        });

        const forwardedHeaders: Record<string, string> = {};
        upstreamResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });

        if (upstreamResponse.status >= 400) {
          const errData = await upstreamResponse.json().catch(() => ({}));
          res.writeHead(upstreamResponse.status, {
            ...forwardedHeaders,
            'Content-Type': 'application/json'
          });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: upstreamResponse.status === 429 ? 'rate_limit_error' : 'api_error',
                message: errData?.error?.message || `Upstream status ${upstreamResponse.status}`
              }
            })
          );
          return;
        }

        const contentType = upstreamResponse.headers.get('content-type') || '';
        if (chatReq.stream && upstreamResponse.body && contentType.includes('text/event-stream')) {
          const anthropicStream = transformOpenAiSseToAnthropicSse(
            upstreamResponse.body,
            requestedModel
          );
          await this.pipeWebStream(req, res, anthropicStream, upstreamResponse.status, {
            ...forwardedHeaders,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });
          return;
        }

        const openAiJson = await upstreamResponse.json().catch(() => ({}));
        const anthropicMsg = openAiToAnthropicMessageResponse(openAiJson, requestedModel);
        res.writeHead(upstreamResponse.status, {
          ...forwardedHeaders,
          'Content-Type': 'application/json'
        });
        res.end(JSON.stringify(anthropicMsg));
        return;
      }

      // OpenAI Stateful Responses API (`/v1/responses` & `/api/v1/responses`)
      if (
        (pathname === '/v1/responses' || pathname === '/api/v1/responses') &&
        req.method === 'POST'
      ) {
        this.providerAgent.notifyConsumerActive(30000);
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        if (body.input === undefined || body.input === null) {
          this.rejectJson(res, 400, "Missing required parameter: 'input' is required.", 'missing_required_parameter');
          return;
        }

        let priorMessages: Array<Record<string, any>> = [];
        const previousResponseId =
          typeof body.previous_response_id === 'string' && body.previous_response_id.trim()
            ? body.previous_response_id.trim()
            : null;
        if (previousResponseId) {
          const prior = getStoredResponse(previousResponseId, 'default');
          if (!prior) {
            this.rejectJson(
              res,
              404,
              `Previous response '${previousResponseId}' not found.`,
              'previous_response_not_found'
            );
            return;
          }
          priorMessages = Array.isArray(prior.messages) ? prior.messages : [];
        }

        const { chatRequest } = responsesInputToChatRequest(body, priorMessages);
        const chatReq = chatRequest as unknown as ChatRequest;
        const shouldStore = body.store !== false;
        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);
        const pcCfg = this.router.getConfig()?.integrations?.paperclip;
        const paperclip = await parseVerifiedPaperclipRequestAsync(req.headers, {
          config: pcCfg,
          isAdminOrSessionCaller: true,
          isLoopbackCaller: isLoopbackRemoteAddress(req.socket?.remoteAddress),
          bodyPaperclip: body.paperclip,
        });
        const effectiveHops = mergeEffectiveHops(hops, paperclip);

        const abortController = new AbortController();
        req.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort(new DOMException('Client closed connection', 'AbortError'));
          }
        });

        const upstreamResponse = await this.router.routeChatCompletion(chatReq, {
          signal: abortController.signal,
          scope: { userId: 'default', origin: 'client' },
          hops: effectiveHops,
          paperclip,
        });

        const forwardedHeaders: Record<string, string> = {};
        upstreamResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });

        if (upstreamResponse.status >= 400) {
          const errPayload = await upstreamResponse.json().catch(() => ({}));
          res.writeHead(upstreamResponse.status, {
            ...forwardedHeaders,
            'Content-Type': 'application/json'
          });
          res.end(JSON.stringify(errPayload));
          return;
        }

        const servedModel =
          upstreamResponse.headers.get('x-eluvix-model') || chatReq.model || body.model || 'eluvix-default';
        const contentType = upstreamResponse.headers.get('content-type') || '';

        if (chatReq.stream && upstreamResponse.body && contentType.includes('text/event-stream')) {
          const responsesStream = transformOpenAiSseToResponsesSse({
            openAiStream: upstreamResponse.body,
            requestedModel: servedModel,
            previousResponseId,
            store: shouldStore,
            onCompleted: ({ responseObject, assistantMessage }) => {
              if (!shouldStore) return;
              saveStoredResponse({
                id: responseObject.id,
                userId: 'default',
                previousResponseId,
                model: servedModel,
                messages: [...chatRequest.messages, assistantMessage],
                response: responseObject
              });
            }
          });
          await this.pipeWebStream(req, res, responsesStream, upstreamResponse.status, {
            ...forwardedHeaders,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
          });
          return;
        }

        const openAiJson = await upstreamResponse.json().catch(() => ({}));
        const { responseObject, assistantMessage } = openAiChatToResponsesObject({
          chatJson: openAiJson,
          requestedModel: servedModel,
          previousResponseId,
          store: shouldStore
        });
        if (shouldStore) {
          saveStoredResponse({
            id: responseObject.id,
            userId: 'default',
            previousResponseId,
            model: servedModel,
            messages: [...chatRequest.messages, assistantMessage],
            response: responseObject
          });
        }
        res.writeHead(upstreamResponse.status, {
          ...forwardedHeaders,
          'Content-Type': 'application/json'
        });
        res.end(JSON.stringify(responseObject));
        return;
      }

      // Retrieve / Delete Stored Response (`/v1/responses/:id` & `/api/v1/responses/:id`)
      if (
        (pathname.startsWith('/v1/responses/') || pathname.startsWith('/api/v1/responses/')) &&
        (req.method === 'GET' || req.method === 'DELETE')
      ) {
        const respId = decodeURIComponent(
          pathname.replace(/^\/(?:api\/)?v1\/responses\//, '')
        ).trim();
        if (!respId) {
          this.rejectJson(res, 400, 'Response ID is required.', 'invalid_request');
          return;
        }
        if (req.method === 'GET') {
          const stored = getStoredResponse(respId, 'default');
          if (!stored) {
            this.rejectJson(res, 404, `Response '${respId}' not found.`, 'response_not_found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(stored.response));
          return;
        }
        const deleted = deleteStoredResponse(respId, 'default');
        if (!deleted) {
          this.rejectJson(res, 404, `Response '${respId}' not found.`, 'response_not_found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: respId, object: 'response.deleted', deleted: true }));
        return;
      }

      // OpenAI Embeddings Router (`/v1/embeddings` & `/api/v1/embeddings`)
      if (
        (pathname === '/v1/embeddings' || pathname === '/api/v1/embeddings') &&
        req.method === 'POST'
      ) {
        this.providerAgent.notifyConsumerActive(15000);
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        if (body.input === undefined || body.input === null) {
          this.rejectJson(res, 400, "Missing required parameter: 'input' is required.", 'missing_required_parameter');
          return;
        }
        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);

        const embResponse = await this.router.routeEmbeddings(body, {
          scope: { userId: 'default', origin: 'client' },
          hops
        });
        const forwardedHeaders: Record<string, string> = {};
        embResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });
        const payload = await embResponse.json().catch(() => ({}));
        res.writeHead(embResponse.status, {
          ...forwardedHeaders,
          'Content-Type': 'application/json'
        });
        res.end(JSON.stringify(payload));
        return;
      }

      // Sovereign Headless Audio STT (`/v1/audio/transcriptions` & `/api/v1/audio/transcriptions`)
      if (
        (pathname === '/v1/audio/transcriptions' || pathname === '/api/v1/audio/transcriptions') &&
        req.method === 'POST'
      ) {
        this.providerAgent.notifyConsumerActive(30000);
        const contentType = req.headers['content-type'] || '';
        const rawBuf = await this.readBodyBuffer(req);
        const syntheticReq = new Request('http://127.0.0.1/upload', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: new Uint8Array(rawBuf)
        });
        const formData = await syntheticReq.formData();
        const fileField = formData.get('file');
        if (!fileField || typeof fileField === 'string') {
          this.rejectJson(res, 400, "Missing required multipart field: 'file'.", 'missing_required_parameter');
          return;
        }
        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);

        const model = formData.get('model');
        const language = formData.get('language');
        const prompt = formData.get('prompt');
        const responseFormat = formData.get('response_format');

        const sttRes = await this.router.routeAudioTranscription(
          {
            file: fileField as Blob,
            filename: (fileField as File).name || 'audio.wav',
            mimeType: (fileField as Blob).type || 'audio/wav',
            ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}),
            ...(typeof language === 'string' && language.trim() ? { language: language.trim() } : {}),
            ...(typeof prompt === 'string' && prompt.trim() ? { prompt: prompt.trim() } : {}),
            ...(typeof responseFormat === 'string' && responseFormat.trim()
              ? { response_format: responseFormat.trim() as any }
              : {})
          },
          {
            scope: { userId: 'default', origin: 'client' },
            hops
          }
        );
        const forwardedHeaders: Record<string, string> = {
          'Content-Type': sttRes.headers.get('content-type') || 'application/json'
        };
        sttRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });
        const outBytes = Buffer.from(await sttRes.arrayBuffer());
        res.writeHead(sttRes.status, forwardedHeaders);
        res.end(outBytes);
        return;
      }

      // Sovereign Headless Audio TTS (`/v1/audio/speech` & `/api/v1/audio/speech`)
      if (
        (pathname === '/v1/audio/speech' || pathname === '/api/v1/audio/speech') &&
        req.method === 'POST'
      ) {
        this.providerAgent.notifyConsumerActive(30000);
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        if (typeof body.input !== 'string' || !body.input.trim()) {
          this.rejectJson(res, 400, "Missing required parameter: 'input' must be a non-empty string.", 'missing_required_parameter');
          return;
        }
        const rawHops = req.headers['x-eluvix-hops'];
        const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
        const hops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);

        const ttsRes = await this.router.routeAudioSpeech(body, {
          scope: { userId: 'default', origin: 'client' },
          hops
        });
        const forwardedHeaders: Record<string, string> = {
          'Content-Type': ttsRes.headers.get('content-type') || 'audio/mpeg'
        };
        ttsRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith('x-eluvix-') || lower === 'retry-after') {
            forwardedHeaders[key] = value;
          }
        });
        const outBytes = Buffer.from(await ttsRes.arrayBuffer());
        res.writeHead(ttsRes.status, forwardedHeaders);
        res.end(outBytes);
        return;
      }

      // Dataset & Distillation Export (`/v1/export` & `/api/v1/export`)
      if ((pathname === '/v1/export' || pathname === '/api/v1/export') && req.method === 'GET') {
        const format = (url.searchParams.get('format') || 'chat').toLowerCase();
        const minScoreRaw = url.searchParams.get('minScore');
        const minScore =
          minScoreRaw !== null && Number.isFinite(parseFloat(minScoreRaw))
            ? Math.max(0, Math.min(1, parseFloat(minScoreRaw)))
            : format === 'dpo'
            ? 0.75
            : 0.6;
        const limitRaw = url.searchParams.get('limit');
        const limit =
          limitRaw !== null && Number.isFinite(parseInt(limitRaw, 10))
            ? Math.max(1, Math.min(5000, parseInt(limitRaw, 10)))
            : 1000;

        if (format === 'sft') {
          const pairs = listDistillationPairs('default', { minScore, limit });
          const rawJsonl = formatDistillationAsSftJsonl(pairs);
          res.writeHead(200, {
            'Content-Type': 'application/jsonl',
            'x-eluvix-export-format': 'sft',
            'x-eluvix-export-count': String(pairs.length),
          });
          res.end(rawJsonl ? `${rawJsonl}\n` : '');
          return;
        }
        if (format === 'dpo') {
          const pairs = listDistillationPairs('default', { minScore, limit });
          const rawJsonl = formatDistillationAsDpoJsonl(pairs);
          const count = rawJsonl ? rawJsonl.split('\n').filter(Boolean).length : 0;
          res.writeHead(200, {
            'Content-Type': 'application/jsonl',
            'x-eluvix-export-format': 'dpo',
            'x-eluvix-export-count': String(count),
          });
          res.end(rawJsonl ? `${rawJsonl}\n` : '');
          return;
        }
        if (format !== 'chat') {
          this.rejectJson(res, 400, `Unsupported export format "${format}".`, 'invalid_format');
          return;
        }
        const db = getDb();
        // Hunt-3 C-L21: the chat branch used to dump the entire history
        // unbounded — sft/dpo already cap at 5000. Honor the same limit
        // (default 1000, max 5000), counted in sessions (one JSONL line
        // per session), at the query, not after loading rows.
        const messages = db
          .prepare(
            `SELECT session_id, role, content FROM chat_history
             WHERE user_id = ? AND session_id IN (
               SELECT session_id FROM chat_history WHERE user_id = ?
               GROUP BY session_id ORDER BY MIN(id) ASC LIMIT ?
             )
             ORDER BY session_id, id ASC`
          )
          .all('default', 'default', limit) as Array<{ session_id: string; role: string; content: string }>;
        const sessions = new Map<string, any[]>();
        for (const msg of messages) {
          if (!sessions.has(msg.session_id)) sessions.set(msg.session_id, []);
          sessions.get(msg.session_id)!.push({ role: msg.role, content: msg.content });
        }
        let jsonl = '';
        for (const msgs of Array.from(sessions.values())) {
          if (msgs.length > 0) jsonl += JSON.stringify({ messages: msgs }) + '\n';
        }
        res.writeHead(200, { 'Content-Type': 'application/jsonl' });
        res.end(jsonl);
        return;
      }

      // Arena Human Preference Vote (`/v1/distillation/vote` & `/api/v1/distillation/vote`)
      if (
        (pathname === '/v1/distillation/vote' || pathname === '/api/v1/distillation/vote') &&
        req.method === 'POST'
      ) {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        const chosenText = typeof body.chosenText === 'string' ? body.chosenText.trim() : '';
        const rejectedText = typeof body.rejectedText === 'string' ? body.rejectedText.trim() : '';
        if (!chosenText || !rejectedText) {
          this.rejectJson(
            res,
            400,
            'Both chosenText and rejectedText must be non-empty strings.',
            'missing_required_parameter'
          );
          return;
        }
        const promptMessages = Array.isArray(body.messages)
          ? body.messages
          : typeof body.prompt === 'string' && body.prompt.trim()
          ? [{ role: 'user', content: body.prompt }]
          : [];
        if (promptMessages.length === 0) {
          this.rejectJson(res, 400, 'prompt or messages[] is required.', 'missing_required_parameter');
          return;
        }
        const winnerUpstreamId = String(body.winnerUpstreamId || body.winnerModel || 'arena-winner');
        const loserUpstreamId = String(body.loserUpstreamId || body.loserModel || 'arena-loser');
        const complexity = estimatePromptComplexity(promptMessages as any);
        const tier = String(body.complexityTier || complexity.label);

        const winnerArm = recordBanditArmOutcome({
          upstreamId: winnerUpstreamId,
          complexityTier: tier,
          success: true,
          weight: 2.0,
        });
        const loserArm =
          loserUpstreamId !== winnerUpstreamId
            ? recordBanditArmOutcome({
                upstreamId: loserUpstreamId,
                complexityTier: tier,
                success: false,
                weight: 1.5,
              })
            : null;
        const pair = captureDistillationPair({
          userId: 'default',
          source: 'arena-vote',
          teacherUpstreamId: winnerUpstreamId,
          studentUpstreamId: loserUpstreamId,
          teacherModel: String(body.winnerModel || winnerUpstreamId),
          studentModel: String(body.loserModel || loserUpstreamId),
          promptMessages,
          chosenText,
          rejectedText,
          privacyConfig: this.config.privacyGuard,
          judgeScoreOverride: 1.0,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, pairId: pair?.id ?? null, winnerArm, loserArm }));
        return;
      }

      // Streamable-HTTP Model Context Protocol (`/v1/mcp` & `/api/v1/mcp`)
      if (pathname === '/v1/mcp' || pathname === '/api/v1/mcp') {
        if (req.method === 'GET') {
          const acceptHdr = String(req.headers.accept || '');
          if (acceptHdr.includes('text/event-stream')) {
            res.writeHead(405, {
              Allow: 'POST',
              'mcp-protocol-version': ELUVIX_MCP_PROTOCOL_VERSION,
            });
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'mcp-protocol-version': ELUVIX_MCP_PROTOCOL_VERSION,
          });
          res.end(
            JSON.stringify({
              name: 'eluvix-sovereign-ai-os',
              protocolVersion: ELUVIX_MCP_PROTOCOL_VERSION,
              transport: 'streamable-http',
              tools: ELUVIX_MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
              resources: ELUVIX_MCP_RESOURCES,
            })
          );
          return;
        }

        if (req.method === 'DELETE') {
          res.writeHead(405, {
            Allow: 'POST',
            'mcp-protocol-version': ELUVIX_MCP_PROTOCOL_VERSION,
          });
          res.end();
          return;
        }

        if (req.method === 'POST') {
          this.providerAgent.notifyConsumerActive(30000);
          const rawHops = req.headers['x-eluvix-hops'];
          const hopsHeader = Array.isArray(rawHops) ? rawHops[0] : rawHops;
          const incomingHops = Math.max(0, parseInt(hopsHeader || '0', 10) || 0);
          if (incomingHops >= 3) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'mcp-protocol-version': ELUVIX_MCP_PROTOCOL_VERSION,
            });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32000,
                  message: `MCP recursion loop blocked (x-eluvix-hops=${incomingHops} >= 3).`,
                },
              })
            );
            return;
          }

          const bodyStr = await this.readBody(req);
          let parsed: unknown;
          try {
            parsed = this.parseJsonBody(bodyStr);
          } catch {
            res.writeHead(400, {
              'Content-Type': 'application/json',
              'mcp-protocol-version': ELUVIX_MCP_PROTOCOL_VERSION,
            });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error: invalid JSON body' },
              })
            );
            return;
          }

          const rpcResponse = await handleEluvixMcpPayload(parsed, {
            router: this.router,
            config: this.config,
            scope: { userId: 'default', origin: 'client' },
            hops: incomingHops,
            allowLocalFileIo: false,
          });

          if (rpcResponse === null) {
            res.writeHead(202, { 'mcp-protocol-version': ELUVIX_MCP_PROTOCOL_VERSION });
            res.end();
            return;
          }

          const negotiatedVersion =
            !Array.isArray(rpcResponse) &&
            typeof (rpcResponse as any)?.result?.protocolVersion === 'string'
              ? (rpcResponse as any).result.protocolVersion
              : ELUVIX_MCP_PROTOCOL_VERSION;

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'mcp-protocol-version': negotiatedVersion,
            'x-eluvix-hops': String(incomingHops + 1),
          });
          res.end(JSON.stringify(rpcResponse));
          return;
        }
      }

      // Golden Eval Suite Runner (`/v1/evals/run` & `/api/v1/evals/run`)
      if (
        (pathname === '/v1/evals/run' || pathname === '/api/v1/evals/run') &&
        req.method === 'POST'
      ) {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        const mode = body?.mode === 'live' ? 'live' : 'dry-run';

        const suite =
          body?.suite && typeof body.suite === 'object' && Array.isArray(body.suite.cases)
            ? body.suite
            : typeof body?.suiteId === 'string'
              ? STARTER_GOLDEN_EVAL_SUITES.find((s) => s.id === body.suiteId)
              : STARTER_GOLDEN_EVAL_SUITES[0];

        if (!suite || !Array.isArray(suite.cases) || suite.cases.length === 0) {
          this.rejectJson(
            res,
            400,
            'A valid Golden Eval suite (with non-empty cases[]) or suiteId is required.',
            'missing_required_parameter'
          );
          return;
        }

        let effectiveConfig: RouterConfig = this.config;
        if (body?.configOverride && typeof body.configOverride === 'object') {
          if (!Array.isArray(body.configOverride.upstreams)) {
            this.rejectJson(res, 400, 'configOverride.upstreams must be an array.', 'invalid_request_error');
            return;
          }
          for (const u of body.configOverride.upstreams) {
            if (u?.endpoint && /^https?:\/\//i.test(u.endpoint)) {
              const check = await validateUpstreamHttpEndpoint(u.endpoint, { allowLoopbackAndLan: true });
              if (!check.ok) {
                this.rejectJson(
                  res,
                  400,
                  `Unsafe upstream endpoint in configOverride ("${u.id}"): ${check.reason}`,
                  'ssrf_blocked'
                );
                return;
              }
            }
          }
          effectiveConfig = body.configOverride as RouterConfig;
        }

        const report = await runEvalSuite(suite, effectiveConfig, {
          mode,
          scope: { userId: 'default', origin: 'playground' },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-eluvix-eval-passed': String(report.passed),
          'x-eluvix-eval-mode': report.mode,
        });
        res.end(JSON.stringify(report));
        return;
      }

      // Cross-Encoder & Sovereign Reranker (`/v1/rerank` & `/api/v1/rerank`)
      if ((pathname === '/v1/rerank' || pathname === '/api/v1/rerank') && req.method === 'POST') {
        const bodyStr = await this.readBody(req);
        const body = this.parseJsonBody(bodyStr);
        const rerankRes = await this.router.routeRerank(body, { userId: 'default' });
        const outText = await rerankRes.text();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        rerankRes.headers.forEach((v, k) => {
          if (k.toLowerCase().startsWith('x-eluvix-')) headers[k] = v;
        });
        res.writeHead(rerankRes.status, headers);
        res.end(outText);
        return;
      }

      // Zero-VRAM `.safetensors` Checkpoint Header Inspector (`/v1/vllm/inspect-checkpoint` & `/api/v1/vllm/inspect-checkpoint`)
      if (
        (pathname === '/v1/vllm/inspect-checkpoint' ||
          pathname === '/api/v1/vllm/inspect-checkpoint') &&
        req.method === 'POST'
      ) {
        try {
          const body = this.parseJsonBody(await this.readBody(req));
          const checkpointDir = typeof body?.checkpointDir === 'string' ? body.checkpointDir.trim() : '';
          if (!checkpointDir) {
            this.rejectJson(res, 400, 'Missing non-empty checkpointDir string.', 'invalid_request_error');
            return;
          }
          const report = inspectSafetensorsCheckpoint(checkpointDir);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(report));
        } catch (err: any) {
          // L-9: err.message here embeds the caller-supplied checkpointDir
          // (an absolute host path). Return a generic message; the
          // detail is logged server-side with a correlation id.
          const correlationId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
          console.error(`[Eluvix Desktop] Checkpoint inspection failed [${correlationId}]:`, err?.message);
          this.rejectJson(res, 400, `Checkpoint inspection failed (ref ${correlationId})`, 'invalid_request_error');
        }
        return;
      }

      // Tamper-Evident Audit Log (`/v1/audit` & `/api/v1/audit`)
      if ((pathname === '/v1/audit' || pathname === '/api/v1/audit') && req.method === 'GET') {
        const verify =
          url.searchParams.get('verify') === '1' ||
          url.searchParams.get('verify') === 'true';
        const limit = Math.max(
          1,
          Math.min(500, parseInt(url.searchParams.get('limit') || '100', 10) || 100)
        );
        const events = listAuditEvents({ limit });
        const verification = verify ? verifyAuditChain() : undefined;
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ...(verification ? { 'x-eluvix-audit-chain-valid': String(verification.valid) } : {}),
        });
        res.end(
          JSON.stringify({
            object: 'list',
            data: events,
            ...(verification ? { verification } : {}),
          })
        );
        return;
      }

      // ZTAgent Zero-Trust Governance (`/v1/ztagent` & `/api/v1/ztagent`)
      if (pathname === '/v1/ztagent' || pathname === '/api/v1/ztagent') {
        if (req.method === 'GET') {
          const ztAgent = this.router.getConfig().ztAgent;
          const summary = getZtAgentSummary();
          const identities = listContainedIdentities();
          // No live probe on a plain GET (audit M6); config is always
          // redacted even though this route is admin-token only (H8).
          const sidecarStatus =
            url.searchParams.get('probe') === '1' && ztAgent?.sidecar?.enabled
              ? await probeZtAgentSidecar(ztAgent.sidecar)
              : null;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              enabled: Boolean(ztAgent?.enabled),
              config: redactZtAgentConfigForApi(ztAgent || null),
              summary,
              identities,
              ...(sidecarStatus ? { sidecarStatus } : {}),
            })
          );
          return;
        }
        if (req.method === 'POST') {
          const body = this.parseJsonBody(await this.readBody(req));
          const action = String(body?.action || '').trim();
          const ztCfg = this.router.getConfig().ztAgent;
          if (action === 'probe-sidecar') {
            const configuredEndpoint = ztCfg?.sidecar?.endpoint;
            const requestedEndpoint =
              typeof body?.endpoint === 'string' && body.endpoint.trim()
                ? body.endpoint.trim().replace(/\/+$/, '')
                : undefined;
            const endpoint = requestedEndpoint || configuredEndpoint;
            // Stored sidecar key only to the configured endpoint (audit M6).
            const isConfiguredEndpoint =
              !!endpoint &&
              !!configuredEndpoint &&
              endpoint.replace(/\/+$/, '') === configuredEndpoint.replace(/\/+$/, '');
            const probeRes = await probeZtAgentSidecar({
              enabled: true,
              endpoint,
              apiKey:
                typeof body?.apiKey === 'string' && body.apiKey.trim()
                  ? body.apiKey.trim()
                  : isConfiguredEndpoint
                    ? ztCfg?.sidecar?.apiKey
                    : undefined,
            });
            res.writeHead(probeRes.reachable ? 200 : 502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(probeRes));
            return;
          }
          if (action === 'contain') {
            const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
            if (!subject) {
              this.rejectJson(res, 400, '"subject" is required to contain an identity', 'invalid_request_error');
              return;
            }
            const record = await containIdentity({
              subject,
              reason: typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Manually contained on Desktop',
              triggerType: 'manual',
              actorId: 'desktop-admin',
              config: ztCfg,
            });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, contained: record }));
            return;
          }
          this.rejectJson(res, 400, 'Unsupported ZTAgent action', 'invalid_request_error');
          return;
        }
      }

      if (
        (pathname.startsWith('/v1/ztagent/identities/') ||
          pathname.startsWith('/api/v1/ztagent/identities/')) &&
        req.method === 'DELETE'
      ) {
        const subjectRaw = pathname.replace(/^\/(?:api\/)?v1\/ztagent\/identities\//, '');
        const decodedSubject = decodeURIComponent(subjectRaw || '').trim();
        if (!decodedSubject) {
          this.rejectJson(res, 400, 'Missing identity subject', 'invalid_request_error');
          return;
        }
        const unblockedLocal = unblockContainedIdentity(decodedSubject, 'desktop-admin');
        const ztCfg = this.router.getConfig().ztAgent;
        const sidecarResult = ztCfg?.sidecar?.enabled
          ? await unblockSidecarIdentity(ztCfg.sidecar, decodedSubject)
          : undefined;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: unblockedLocal || Boolean(sidecarResult?.unblocked),
            subject: decodedSubject,
            unblockedLocal,
            ...(sidecarResult ? { sidecar: sidecarResult } : {}),
          })
        );
        return;
      }

      // Versioned Prompt Registry (`/v1/prompts` & `/api/v1/prompts`)
      if (pathname === '/v1/prompts' || pathname === '/api/v1/prompts') {
        if (req.method === 'GET') {
          const resolveRef = url.searchParams.get('resolve');
          if (resolveRef) {
            const resolved = resolvePromptTemplate(resolveRef);
            if (!resolved) {
              this.rejectJson(res, 404, `Prompt "${resolveRef}" not found.`, 'not_found_error');
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(resolved));
            return;
          }
          const id = url.searchParams.get('id') || undefined;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: listPromptVersions(id) }));
          return;
        }
        if (req.method === 'POST') {
          const body = this.parseJsonBody(await this.readBody(req));
          if (body?.action === 'promote') {
            const aliasRec = promotePromptAlias({
              promptId: String(body.promptId || body.id || ''),
              alias: String(body.alias || 'production'),
              version: Number(body.version || 1),
              minEvalScore: typeof body.minEvalScore === 'number' ? body.minEvalScore : undefined,
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(aliasRec));
            return;
          }
          const verRec = registerPromptVersion({
            id: String(body.id || ''),
            systemTemplate: String(body.systemTemplate || ''),
            description: body.description,
            variablesSchema: body.variablesSchema,
            modelHint: body.modelHint,
            evalScore: typeof body.evalScore === 'number' ? body.evalScore : undefined,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(verRec));
          return;
        }
      }

      // Batch Files (`/v1/files` & `/api/v1/files`)
      if (pathname === '/v1/files' || pathname === '/api/v1/files') {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: listBatchFiles('default') }));
          return;
        }
        if (req.method === 'POST') {
          const body = this.parseJsonBody(await this.readBody(req));
          const created = createBatchFile({
            filename: body.filename || 'batch.jsonl',
            purpose: body.purpose || 'batch',
            contentJsonl: body.content || body.content_jsonl || '',
            userId: 'default',
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(created));
          return;
        }
      }

      const fileContentMatch = /^\/(?:api\/)?v1\/files\/([^/]+)\/content$/.exec(pathname);
      if (fileContentMatch && req.method === 'GET') {
        const content = getBatchFileContent(fileContentMatch[1], 'default');
        if (content === null) {
          this.rejectJson(res, 404, 'File not found', 'not_found_error');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/jsonl; charset=utf-8' });
        res.end(content);
        return;
      }

      // Batch Jobs (`/v1/batches` & `/api/v1/batches`)
      if (pathname === '/v1/batches' || pathname === '/api/v1/batches') {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: listBatchJobs('default') }));
          return;
        }
        if (req.method === 'POST') {
          const body = this.parseJsonBody(await this.readBody(req));
          const job = createBatchJob({
            input_file_id: String(body.input_file_id || ''),
            endpoint: body.endpoint,
            completion_window: body.completion_window,
            metadata: body.metadata,
            userId: 'default',
          });
          if (job.status === 'in_progress') {
            if (body.await_completion === true) {
              const done = await executeBatchJob(job.id, this.router, { userId: 'default' });
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(done || job));
              return;
            }
            queueMicrotask(() => {
              void executeBatchJob(job.id, this.router, { userId: 'default' }).catch(() => {});
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(job));
          return;
        }
      }

      const batchIdMatch = /^\/(?:api\/)?v1\/batches\/([^/]+)(?:\/cancel)?$/.exec(pathname);
      if (batchIdMatch) {
        const batchId = batchIdMatch[1];
        if (req.method === 'GET') {
          const job = getBatchJob(batchId, 'default');
          if (!job) {
            this.rejectJson(res, 404, 'Batch not found', 'not_found_error');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(job));
          return;
        }
        if (req.method === 'POST') {
          const cancelled = cancelBatchJob(batchId, 'default');
          if (!cancelled) {
            this.rejectJson(res, 404, 'Batch not found', 'not_found_error');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(cancelled));
          return;
        }
      }

      // Alerting Webhooks (`/v1/webhooks` & `/api/v1/webhooks`)
      if (pathname === '/v1/webhooks' || pathname === '/api/v1/webhooks') {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: listAlertWebhooks('default') }));
          return;
        }
        if (req.method === 'POST') {
          const body = this.parseJsonBody(await this.readBody(req));
          if (body?.action === 'test') {
            const dispatched = await dispatchAlertWebhooks({
              event: body.event || 'budget.threshold',
              severity: body.severity || 'info',
              summary: body.summary || 'Desktop test webhook',
              data: body.data || {},
              userId: 'default',
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(dispatched));
            return;
          }
          const created = registerAlertWebhook({
            name: String(body.name || 'Alert Webhook'),
            url: String(body.url || ''),
            provider: body.provider,
            secret: body.secret,
            events: body.events,
            enabled: body.enabled,
            userId: 'default',
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(created));
          return;
        }
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id') || '';
          const deleted = deleteAlertWebhook(id, 'default');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id, deleted }));
          return;
        }
      }

      // Scoped API Key & Policy Manager (`/v1/keys` & `/api/v1/keys`)
      if (pathname === '/v1/keys' || pathname === '/api/v1/keys') {
        if (req.method === 'GET') {
          const keys = listNamedApiKeys('eluvix').map(({ keyHash: _omit, ...k }) => ({
            ...k,
            ...(k.paperclip ? { paperclip: sanitizePaperclipKeyPolicyForDisplay(k.paperclip) } : {}),
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: keys }));
          return;
        }
        if (req.method === 'POST') {
          const body = this.parseJsonBody(await this.readBody(req));
          const rawPc = body?.paperclip && typeof body.paperclip === 'object' ? body.paperclip : undefined;
          const paperclip: PaperclipKeyPolicy | undefined = rawPc
            ? {
                ...(Array.isArray(rawPc.companyIds)
                  ? { companyIds: rawPc.companyIds.map(String).map((s: string) => s.trim()).filter(Boolean) }
                  : {}),
                ...(Array.isArray(rawPc.agentIds)
                  ? { agentIds: rawPc.agentIds.map(String).map((s: string) => s.trim()).filter(Boolean) }
                  : {}),
                ...(typeof rawPc.maxTier === 'string' && rawPc.maxTier ? { maxTier: rawPc.maxTier } : {}),
                ...(typeof rawPc.maxCostPer1kUsd === 'number' && Number.isFinite(rawPc.maxCostPer1kUsd)
                  ? { maxCostPer1kUsd: rawPc.maxCostPer1kUsd }
                  : {}),
                ...(typeof rawPc.allowUnsignedContext === 'boolean'
                  ? { allowUnsignedContext: rawPc.allowUnsignedContext }
                  : {}),
                ...(typeof rawPc.hmacSecret === 'string' && rawPc.hmacSecret.trim()
                  ? { hmacSecret: rawPc.hmacSecret.trim() }
                  : {}),
              }
            : undefined;
          const requestedScopes = Array.isArray(body?.scopes)
            ? body.scopes.map((s: unknown) => String(s).trim().toLowerCase()).filter(isValidApiKeyScope)
            : (['chat'] as ApiKeyScope[]);
          const created = createNamedApiKey(
            {
              label: typeof body?.label === 'string' ? body.label : 'Scoped API Key',
              origin: body?.origin === 'harness' || body?.origin === 'playground' ? body.origin : 'client',
              userId: typeof body?.userId === 'string' && body.userId.trim() ? body.userId.trim() : 'default',
              role: body?.role,
              scopes: requestedScopes.length > 0 ? requestedScopes : (['chat'] as ApiKeyScope[]),
              expiresAt: typeof body?.expiresAt === 'string' && body.expiresAt.trim() ? body.expiresAt.trim() : undefined,
              maxDailySpendUsd:
                typeof body?.maxDailySpendUsd === 'number' && Number.isFinite(body.maxDailySpendUsd)
                  ? body.maxDailySpendUsd
                  : undefined,
              rpm: typeof body?.rpm === 'number' && Number.isFinite(body.rpm) ? body.rpm : undefined,
              paperclip,
              actorId: 'default',
            },
            'eluvix'
          );
          const { keyHash: _omit, ...safeCreated } = created;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...safeCreated,
              ...(safeCreated.paperclip
                ? { paperclip: sanitizePaperclipKeyPolicyForDisplay(safeCreated.paperclip) }
                : {}),
            })
          );
          return;
        }
        if (req.method === 'DELETE') {
          let id = url.searchParams.get('id')?.trim() || '';
          if (!id) {
            try {
              const body = this.parseJsonBody(await this.readBody(req));
              if (typeof body?.id === 'string') id = body.id.trim();
            } catch {}
          }
          if (!id) {
            this.rejectJson(res, 400, 'API key id is required.', 'invalid_request');
            return;
          }
          const deleted = revokeNamedApiKey(id, 'eluvix', 'default');
          if (!deleted) {
            this.rejectJson(res, 404, `API key '${id}' not found.`, 'not_found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id, deleted: true }));
          return;
        }
      }

      // Personas Phase 1: secretary progress report + persona list.
      // Admin-token routes by default (isDesktopAdminRoute fail-closed).
      if ((pathname === '/v1/report' || pathname === '/api/v1/report') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON in request body.', code: 'invalid_json' } }));
          return;
        }
        const personaHeader = req.headers['x-eluvix-persona'];
        const requestedPersona =
          (Array.isArray(personaHeader) ? personaHeader[0] : personaHeader) ||
          (typeof body?.persona === 'string' ? body.persona : null) ||
          'secretary';
        try {
          const resolved = resolvePersona({
            requestedId: requestedPersona,
            scopes: ['*'],
            custom: this.router.getConfig()?.personas,
          });
          if (!resolved || resolved.persona.id !== 'secretary') {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Progress reports are a secretary-persona function.', code: 'persona_forbidden' } }));
            return;
          }
        } catch (err) {
          if (err instanceof PersonaError) {
            res.writeHead(err.code === 'persona_forbidden' ? 403 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        const since =
          body && 'since' in body
            ? typeof body.since === 'string'
              ? body.since
              : null
            : undefined;
        const report = await this.router.progressReport({ userId: 'default', since, scopes: ['*'] });
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify(report));
        return;
      }

      if ((pathname === '/v1/personas' || pathname === '/api/v1/personas') && req.method === 'GET') {
        const personas = listPersonas(this.router.getConfig()?.personas).map((persona) => ({
          id: persona.id,
          name: persona.name,
          description: persona.description,
          voice: persona.voice,
          modelTier: persona.modelTier,
          toolAllowlist: persona.toolAllowlist,
          memoryScopes: persona.memoryScopes,
          readOnly: Boolean(persona.readOnly),
          budget: persona.budget ?? {},
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ personas }));
        return;
      }

      // Personas Phase 2/4: delegation, briefing, OpenProject mirror.
      // Admin-token routes by default (isDesktopAdminRoute fail-closed).
      if ((pathname === '/v1/delegate' || pathname === '/api/v1/delegate') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON in request body.', code: 'invalid_json' } }));
          return;
        }
        try {
          const service = createDelegationService({
            config: (this.router.getConfig() as any)?.delegation,
            store: createDbDelegationStore(getDb()),
          });
          const delegation = await service.createDelegation({
            persona: body?.persona, title: body?.title, body: body?.body,
            repo: typeof body?.repo === 'string' ? body.repo : undefined,
            context: typeof body?.context === 'string' ? body.context : undefined,
            userId: 'default',
          });
          res.writeHead(201, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
          res.end(JSON.stringify(delegation));
        } catch (err) {
          if (err instanceof DelegationError) {
            const status = err.code === 'invalid_input' ? 400
              : err.code === 'not_found' ? 404
              : err.code === 'unconfigured' ? 503 : 502;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code,
              ...((err as any).delegationId ? { delegationId: (err as any).delegationId } : {}) } }));
            return;
          }
          throw err;
        }
        return;
      }
      const delegateGet = pathname.match(/^\/(?:api\/)?v1\/delegate\/([^/]+)$/);
      if (delegateGet && req.method === 'GET') {
        try {
          const service = createDelegationService({
            config: (this.router.getConfig() as any)?.delegation,
            store: createDbDelegationStore(getDb()),
          });
          const delegation = await service.getDelegation(
            decodeURIComponent(delegateGet[1]), { userId: 'default', allowUnrecorded: true } as any);
          res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
          res.end(JSON.stringify(delegation));
        } catch (err) {
          if (err instanceof DelegationError) {
            const status = err.code === 'invalid_input' ? 400
              : err.code === 'not_found' ? 404
              : err.code === 'unconfigured' ? 503 : 502;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      // Secretary console parity (Phase 1c): audit / autonomy /
      // commitments for the desktop owner (memory / debrief GET+POST
      // parity handlers live with the other /v1/secretary/* routes
      // below and serve both /v1 and /api/v1 paths). Admin-token routes
      // by default (isDesktopAdminRoute fail-closed); the per-install
      // admin token is the desktop tap channel, and every read/write is
      // scoped to the single desktop owner identity ('default'), the
      // same owner the briefing/delegation routes above use. Shapes
      // mirror the Next.js /api/v1/secretary/* handlers.
      if (pathname === '/api/v1/secretary/audit' && req.method === 'GET') {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const limitRaw = Number(url.searchParams.get('limit'));
        const events = listSecretaryAuditForOwner({
          ownerId: 'default',
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
          action: url.searchParams.get('action')?.trim() || undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify({ ownerId: 'default', count: events.length, events }));
        return;
      }

      if (pathname === '/api/v1/secretary/autonomy' && (req.method === 'GET' || req.method === 'PUT')) {
        try {
          let defaults = getAutonomyDefaults('default');
          if (req.method === 'PUT') {
            const text = await this.readBody(req);
            const body = text.trim() ? this.parseJsonBody(text) : {};
            defaults = setAutonomyDefaults({
              ownerId: 'default',
              autonomyPerTask: body?.autonomyPerTask,
              replace: body?.replace === true,
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
          res.end(JSON.stringify({
            ownerId: defaults.ownerId,
            defaultMode: defaults.defaultMode,
            overrides: defaults.overrides,
            autonomyPerTask: defaults.effective,
            tasks: AUTONOMY_TASKS.map((t) => ({
              task: t.task,
              approval: t.approval,
              scopes: t.scopes,
              mode: defaults.effective[t.task],
              source: defaults.overrides[t.task] ? 'owner' : 'default',
            })),
            updatedAt: defaults.updatedAt,
          }));
        } catch (err) {
          if (err instanceof SecretaryConsoleError) {
            this.rejectJson(res, 400, err.message, err.code);
            return;
          }
          throw err;
        }
        return;
      }

      if (pathname === '/api/v1/secretary/commitments' && req.method === 'GET') {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const windowParam = url.searchParams.get('windowDays');
        const windowRaw = windowParam === null ? NaN : Number(windowParam);
        const cfg = this.router.getConfig() as any;
        const calSvc = createCalendarService({ store: createDbCalendarStore(getDb()) });
        const delSvc = createDelegationService({
          config: cfg?.delegation,
          store: createDbDelegationStore(getDb()),
        });
        const aprSvc = createApprovalService({
          store: createDbApprovalStore(getDb()),
          config: cfg?.approvals,
          calendarService: calSvc,
        });
        const excludedSections: Array<{ section: string; reason: string }> = [];
        let delegations: Awaited<ReturnType<typeof delSvc.listDelegations>> = [];
        try {
          delegations = await delSvc.listDelegations('default', 50, {
            statuses: ['queued', 'running', 'in_review', 'blocked'],
          });
        } catch {
          excludedSections.push({ section: 'delegations', reason: 'unavailable' });
        }
        const board = buildCommitmentsBoard({
          ownerId: 'default',
          reminders: calSvc.listReminders('default', { status: 'pending', limit: 100 }),
          delegations,
          approvals: aprSvc.listApprovals('default', 'pending', 50),
          excludedSections,
          windowDays: Number.isFinite(windowRaw) && windowRaw >= 0 ? windowRaw : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify(board));
        return;
      }

      if ((pathname === '/v1/briefing' || pathname === '/api/v1/briefing') && req.method === 'GET') {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const peekParam = url.searchParams.get('peek')?.trim().toLowerCase();
        const isPeek = peekParam === '1' || peekParam === 'true';
        const cfg = this.router.getConfig() as any;
        const timeZone =
          url.searchParams.get('tz')?.trim() || cfg?.briefings?.timezone || cfg?.calendar?.timezone;
        const sinceParam = url.searchParams.get('since');
        const calSvc = createCalendarService({ store: createDbCalendarStore(getDb()) });
        const delSvc = createDelegationService({
          config: cfg?.delegation,
          store: createDbDelegationStore(getDb()),
        });
        const aprSvc = createApprovalService({
          store: createDbApprovalStore(getDb()),
          config: cfg?.approvals,
          delegationService: cfg?.delegation?.multica ? delSvc : undefined,
          calendarService: calSvc,
        });
        const briefing = await composeBriefing({
          config: cfg?.briefings,
          progressReport: () =>
            this.router.progressReport({
              userId: 'default',
              scopes: ['*'],
              commitSince: !isPeek,
              timeZone,
              ...(sinceParam !== null ? { since: sinceParam || null } : {}),
            }),
          calendar: async () => calendarBriefingSection(calSvc, 'default', new Date(), { timeZone }),
          delegatedWork: async () => {
            const delegations = await delSvc.listDelegations('default', 20);
            const section = delegatedWorkReportSection(delegations);
            return {
              id: 'delegated-work' as const,
              status: section.status === 'ok' ? ('ok' as const) : ('unavailable' as const),
              headline: section.headline,
              items: section.blockers,
              needsUser: section.nextActions,
            };
          },
          approvals: async () => approvalsBriefingSection(aprSvc.listApprovals('default', 'pending', 20)),
        });
        if (url.searchParams.get('format')?.trim().toLowerCase() === 'audio') {
          const hasTts = this.router.getUpstreams().some(
            (u: any) =>
              isDedicatedAudioUpstreamType(u.type) ||
              (Array.isArray(u.capabilities) && u.capabilities.includes('tts')) ||
              u.type === 'eluvix'
          );
          if (!hasTts) {
            res.writeHead(503, { 'Content-Type': 'application/json', 'x-eluvix-persona': briefing.persona });
            res.end(JSON.stringify({ error: { message: 'No TTS audio upstream configured.', code: 'tts_unconfigured' } }));
            return;
          }
          const voice =
            url.searchParams.get('voice')?.trim() ||
            resolvePersonaTtsVoice('persona-secretary', cfg?.audio);
          const audioRes = await this.router.routeAudioSpeech(
            { input: briefing.spokenSummary, voice, response_format: (url.searchParams.get('audio_format') as any) || 'mp3' },
            { scope: { userId: 'default', scopes: ['*'], personaId: 'secretary' }, hops: 1 }
          );
          const buf = Buffer.from(await audioRes.arrayBuffer());
          res.writeHead(audioRes.status, {
            'Content-Type': audioRes.headers.get('content-type') || 'audio/mpeg',
            'x-eluvix-persona': briefing.persona,
            'x-eluvix-persona-voice': voice,
          });
          res.end(buf);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': briefing.persona });
        res.end(JSON.stringify(briefing));
        return;
      }
      if ((pathname === '/v1/briefing/speak' || pathname === '/api/v1/briefing/speak') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON in request body.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const hasTts = this.router.getUpstreams().some(
          (u: any) =>
            isDedicatedAudioUpstreamType(u.type) ||
            (Array.isArray(u.capabilities) && u.capabilities.includes('tts')) ||
            u.type === 'eluvix'
        );
        if (!hasTts) {
          res.writeHead(503, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
          res.end(JSON.stringify({ error: { message: 'No TTS audio upstream configured.', code: 'tts_unconfigured' } }));
          return;
        }
        let spoken = typeof body?.text === 'string' && body.text.trim() ? body.text.trim() : '';
        if (!spoken) {
          const timeZone =
            (typeof body?.timezone === 'string' && body.timezone.trim()) ||
            cfg?.briefings?.timezone ||
            cfg?.calendar?.timezone;
          const isPeek = body?.peek !== false;
          const calSvc = createCalendarService({ store: createDbCalendarStore(getDb()) });
          const delSvc = createDelegationService({ config: cfg?.delegation, store: createDbDelegationStore(getDb()) });
          const aprSvc = createApprovalService({
            store: createDbApprovalStore(getDb()),
            config: cfg?.approvals,
            delegationService: cfg?.delegation?.multica ? delSvc : undefined,
            calendarService: calSvc,
          });
          const briefing = await composeBriefing({
            config: cfg?.briefings,
            progressReport: () =>
              this.router.progressReport({ userId: 'default', scopes: ['*'], commitSince: !isPeek, timeZone }),
            calendar: async () => calendarBriefingSection(calSvc, 'default', new Date(), { timeZone }),
            delegatedWork: async () => {
              const section = delegatedWorkReportSection(await delSvc.listDelegations('default', 20));
              return {
                id: 'delegated-work' as const,
                status: section.status === 'ok' ? ('ok' as const) : ('unavailable' as const),
                headline: section.headline,
                items: section.blockers,
                needsUser: section.nextActions,
              };
            },
            approvals: async () => approvalsBriefingSection(aprSvc.listApprovals('default', 'pending', 20)),
          });
          spoken = briefing.spokenSummary;
        }
        const voice =
          (typeof body?.voice === 'string' && body.voice.trim()) ||
          resolvePersonaTtsVoice('persona-secretary', cfg?.audio);
        const audioRes = await this.router.routeAudioSpeech(
          { input: spoken, voice, response_format: (body?.response_format as any) || 'mp3' },
          { scope: { userId: 'default', scopes: ['*'], personaId: 'secretary' }, hops: 1 }
        );
        const buf = Buffer.from(await audioRes.arrayBuffer());
        res.writeHead(audioRes.status, {
          'Content-Type': audioRes.headers.get('content-type') || 'audio/mpeg',
          'x-eluvix-persona': 'secretary',
          'x-eluvix-persona-voice': voice,
        });
        res.end(buf);
        return;
      }
      if ((pathname === '/v1/secretary/manifests' || pathname === '/api/v1/secretary/manifests') && req.method === 'GET') {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
        const activeOnly = ['1', 'true'].includes((url.searchParams.get('activeOnly') || '').toLowerCase());
        const cfg = this.router.getConfig() as any;
        const signingKey = cfg?.secretary?.manifestSigningKey;
        const manifests = createDbManifestStore()
          .listByOwner('default', limit)
          .map((rec) => ({
            manifest: rec.manifest,
            closedAt: rec.closedAt,
            active: !rec.closedAt && isManifestActive(rec.manifest, new Date(), signingKey),
            toolCallCounts: loadManifestToolCallCounts(rec.manifest.id),
          }))
          .filter((entry) => (!activeOnly ? true : entry.active));
        const templates = Object.values(SCOPE_TEMPLATES).map((t) => ({
          scope: t.scope,
          purpose: t.purpose,
          modelCeiling: t.modelCeiling,
          ...(t.requiredDomain ? { requiredDomain: t.requiredDomain } : {}),
          tools: t.tools.map((tool) => ({ tool: tool.tool, maxCalls: tool.maxCalls, approval: tool.approval })),
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ownerId: 'default',
          defaultScope: cfg?.secretary?.defaultScope || 'personal',
          configuredAutonomyPerTask: cfg?.secretary?.autonomyPerTask ?? {},
          manifests,
          templates,
        }));
        return;
      }
      if ((pathname === '/v1/secretary/manifests' || pathname === '/api/v1/secretary/manifests') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const scope = typeof body?.scope === 'string' ? body.scope.trim().toLowerCase() : '';
        if (!scope || !SCOPE_TEMPLATES[scope]) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Unknown secretary scope: ${scope || '(missing)'}.`, code: 'unknown_scope' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const signingKey = cfg?.secretary?.manifestSigningKey;
        const mergedAutonomy =
          cfg?.secretary?.autonomyPerTask || body?.autonomyPerTask
            ? { ...(cfg?.secretary?.autonomyPerTask ?? {}), ...(body?.autonomyPerTask ?? {}) }
            : undefined;
        try {
          const mintInput = {
            identity: { userId: 'default', scopes: ['*'], via: 'desktop-admin' },
            scope,
            purpose: typeof body?.purpose === 'string' ? body.purpose : undefined,
            ttlHours: typeof body?.ttlHours === 'number' ? body.ttlHours : undefined,
            autonomyPerTask: mergedAutonomy,
            signingKey,
          };
          const result =
            typeof body?.switchFromManifestId === 'string' && body.switchFromManifestId
              ? switchScopeManifest({
                  ...mintInput,
                  current: loadManifestForOwner({ id: body.switchFromManifestId, ownerId: 'default', signingKey }),
                })
              : mintScopeManifest(mintInput);
          res.writeHead(201, {
            'Content-Type': 'application/json',
            'x-eluvix-manifest': result.manifest.id,
            'x-eluvix-scope': result.manifest.scope,
          });
          res.end(JSON.stringify({ manifest: result.manifest, notices: result.notices }));
        } catch (err) {
          if (err instanceof ManifestError) {
            res.writeHead(err.code === 'not_found' ? 404 : 403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      const manifestCloseMatch = pathname.match(/^\/(?:api\/)?v1\/secretary\/manifests\/([^/]+)\/close$/);
      if (manifestCloseMatch && req.method === 'POST') {
        const cfg = this.router.getConfig() as any;
        try {
          const closed = closeScopeManifest({
            id: decodeURIComponent(manifestCloseMatch[1]),
            ownerId: 'default',
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(closed));
        } catch (err) {
          if (err instanceof ManifestError) {
            res.writeHead(err.code === 'not_found' ? 404 : 403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      if ((pathname === '/v1/secretary/memory' || pathname === '/api/v1/secretary/memory') && req.method === 'GET') {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const scope = url.searchParams.get('scope') || undefined;
        const q = url.searchParams.get('q') || '';
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify({
          ownerId: 'default',
          scope: scope ?? null,
          fts5: core.fts5Available(),
          episodic: q.trim()
            ? core.searchEpisodic({ ownerId: 'default', scope, query: q, limit })
            : core.listEpisodic({ ownerId: 'default', scope, limit }),
          semantic: core.listSemantic({ ownerId: 'default', scope, includeDecayed: true, limit }),
          procedural: core.listProcedural({ ownerId: 'default', scope, limit }),
        }));
        return;
      }
      if ((pathname === '/v1/secretary/memory' || pathname === '/api/v1/secretary/memory') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        const scope = typeof body?.scope === 'string' && body.scope.trim() ? body.scope.trim().toLowerCase() : 'personal';
        try {
          if (body?.action === 'propose-candidate') {
            const proposed = core.proposeSemanticCandidate({
              ownerId: 'default',
              scope,
              subject: String(body.subject ?? ''),
              predicate: String(body.predicate ?? ''),
              object: String(body.object ?? ''),
              confidence: typeof body.confidence === 'number' ? body.confidence : undefined,
              evidenceIds: Array.isArray(body.evidenceIds) ? body.evidenceIds : undefined,
              source: 'manual-propose',
            });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(proposed));
            return;
          }
          if (body?.action === 'propose-rule') {
            const proposed = core.proposeProceduralRule({
              ownerId: 'default',
              scope,
              ruleKey: String(body.ruleKey ?? ''),
              ruleText: String(body.ruleText ?? ''),
              evidenceIds: Array.isArray(body.evidenceIds) ? body.evidenceIds : undefined,
            });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(proposed));
            return;
          }
          const result = core.captureEpisodic({
            ownerId: 'default',
            scope,
            manifestId: null,
            source: typeof body?.source === 'string' ? body.source : 'desktop-rest-memory',
            text: String(body?.text ?? body?.content ?? ''),
            metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : undefined,
          });
          if (!result.stored) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Memory write blocked by the forced memory gate.', code: 'memory_gate_blocked', rules: result.rules } }));
            return;
          }
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          if (err instanceof MemoryCoreError) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      if ((pathname === '/v1/secretary/memory/promotions/decide' || pathname === '/api/v1/secretary/memory/promotions/decide') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        const decisions = Array.isArray(body?.decisions) ? body.decisions : [];
        try {
          const result =
            body?.kind === 'procedural'
              ? core.decideProceduralRules({ ownerId: 'default', channel: 'tap', decisions })
              : core.decideSemanticCandidates({ ownerId: 'default', channel: 'tap', decisions });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ channel: 'tap', ...result }));
        } catch (err) {
          if (err instanceof MemoryCoreError) {
            res.writeHead(err.code === 'not_found' ? 404 : err.code === 'tap_required' ? 403 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      if ((pathname === '/v1/secretary/memory/forget' || pathname === '/api/v1/secretary/memory/forget') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        try {
          const result = core.forget({
            ownerId: 'default',
            channel: 'tap',
            id: typeof body?.id === 'string' ? body.id : undefined,
            scope: typeof body?.scope === 'string' ? body.scope : undefined,
            query: typeof body?.query === 'string' ? body.query : undefined,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ channel: 'tap', ...result }));
        } catch (err) {
          if (err instanceof MemoryCoreError) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      if ((pathname === '/v1/secretary/memory/extract' || pathname === '/api/v1/secretary/memory/extract') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        const scope = typeof body?.scope === 'string' && body.scope.trim() ? body.scope.trim().toLowerCase() : 'personal';
        const result =
          body?.action === 'retention'
            ? core.runRetention({ ownerId: 'default', scopes: [scope], retentionDaysByScope: cfg?.secretary?.memory?.retentionDaysByScope })
            : body?.action === 'export'
              ? core.exportScope({ ownerId: 'default', scope })
              : await core.extractSemanticCandidates({ ownerId: 'default', scope });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      if ((pathname === '/v1/secretary/debrief' || pathname === '/api/v1/secretary/debrief') && req.method === 'GET') {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const scope = url.searchParams.get('scope') || undefined;
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        const items = core.listDebrief({ ownerId: 'default', scope, limit: 200 });
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify({ ownerId: 'default', items }));
        return;
      }
      if ((pathname === '/v1/secretary/debrief' || pathname === '/api/v1/secretary/debrief') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        try {
          if (body?.action === 'schedule') {
            const item = core.scheduleDebrief({
              ownerId: 'default',
              id: String(body.id ?? ''),
              scheduledFor: typeof body.scheduledFor === 'string' ? body.scheduledFor : undefined,
              deferMinutes: typeof body.deferMinutes === 'number' ? body.deferMinutes : undefined,
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ item }));
            return;
          }
          if (body?.action === 'enqueue') {
            const scope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim().toLowerCase() : 'personal';
            const enqueued = core.enqueueDebrief({
              ownerId: 'default',
              scope,
              kind: ['ambiguity', 'contradiction', 'low-confidence', 'unexplained'].includes(body.kind)
                ? body.kind
                : 'unexplained',
              question: String(body.question ?? ''),
              proposedGuess: typeof body.proposedGuess === 'string' ? body.proposedGuess : undefined,
              evidenceIds: Array.isArray(body.evidenceIds) ? body.evidenceIds : undefined,
              scheduledFor: typeof body.scheduledFor === 'string' ? body.scheduledFor : undefined,
            });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(enqueued));
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: "action must be 'schedule' or 'enqueue'.", code: 'invalid_input' } }));
        } catch (err) {
          if (err instanceof MemoryCoreError) {
            res.writeHead(err.code === 'not_found' ? 404 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      if ((pathname === '/v1/secretary/debrief/resolve' || pathname === '/api/v1/secretary/debrief/resolve') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        try {
          const result = core.resolveDebrief({
            ownerId: 'default',
            id: String(body?.id ?? ''),
            channel: 'tap',
            resolution: String(body?.resolution ?? ''),
            approveGuess: body?.approveGuess === true,
            dismiss: body?.dismiss === true,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          if (err instanceof MemoryCoreError) {
            res.writeHead(err.code === 'not_found' ? 404 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
            return;
          }
          throw err;
        }
        return;
      }
      if ((pathname === '/v1/secretary/tick' || pathname === '/api/v1/secretary/tick') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const db = getDb();
        const calSvc = createCalendarService({ store: createDbCalendarStore(db) });
        const delSvc = createDelegationService({ config: cfg?.delegation, store: createDbDelegationStore(db) });
        const aprSvc = createApprovalService({
          store: createDbApprovalStore(db),
          config: cfg?.approvals,
          delegationService: cfg?.delegation?.multica ? delSvc : undefined,
          calendarService: calSvc,
        });
        const core = getSecretaryMemoryCore({ guardConfig: { promptGuard: cfg?.promptGuard, privacyGuard: cfg?.privacyGuard } });
        const result = await runSecretaryMaintenanceTick({
          db,
          briefingsConfig: cfg?.briefings,
          memoryConfig: cfg?.secretary?.memory,
          memoryCore: core,
          ownerId: 'default',
          idleMinutes: typeof body?.idleMinutes === 'number' ? body.idleMinutes : undefined,
          composeBriefingForUser: async (userId) =>
            composeBriefing({
              config: cfg?.briefings,
              userId,
              progressReport: () =>
                this.router.progressReport({
                  userId,
                  scopes: ['*'],
                  commitSince: true,
                  timeZone: cfg?.briefings?.timezone || cfg?.calendar?.timezone,
                }),
              calendar: async () =>
                calendarBriefingSection(calSvc, userId, new Date(), {
                  timeZone: cfg?.briefings?.timezone || cfg?.calendar?.timezone,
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
              approvals: async () => approvalsBriefingSection(aprSvc.listApprovals(userId, 'pending', 20)),
            }),
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify(result));
        return;
      }
      if ((pathname === '/v1/calendar/sync' || pathname === '/api/v1/calendar/sync') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON in request body.', code: 'invalid_json' } }));
          return;
        }
        const direction =
          body?.direction === 'pull' || body?.direction === 'push' || body?.direction === 'bidirectional'
            ? body.direction
            : 'bidirectional';
        const calendarConfig = (this.router.getConfig() as any)?.calendar;
        const svc = createCalendarService({ store: createDbCalendarStore(getDb()) });
        const icsResults = [];
        for (const feed of calendarConfig?.icsFeeds ?? []) {
          if (feed.enabled === false) continue;
          try { icsResults.push(await syncIcsFeed(svc, 'default', feed)); } catch {}
        }
        let caldavResult = null;
        if (calendarConfig?.caldav?.enabled) {
          try {
            caldavResult = await syncCalDavCalendar(svc, 'default', calendarConfig.caldav, { direction });
          } catch (err) {
            if (err instanceof CalendarSyncError) {
              const status = err.code === 'write_disabled' || err.code === 'ssrf_blocked' ? 403 : err.code === 'invalid_config' ? 400 : 502;
              res.writeHead(status, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: err.message, code: err.code } }));
              return;
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-eluvix-persona': 'secretary' });
        res.end(JSON.stringify({ syncedAt: new Date().toISOString(), direction, ics: icsResults, caldav: caldavResult }));
        return;
      }
      if ((pathname === '/v1/mirror/openproject' || pathname === '/api/v1/mirror/openproject') && req.method === 'POST') {
        let body: any = {};
        try {
          const text = await this.readBody(req);
          if (text.trim()) body = this.parseJsonBody(text);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON in request body.', code: 'invalid_json' } }));
          return;
        }
        const cfg = this.router.getConfig() as any;
        const result = await mirrorPaperclipGoalsToOpenProject({
          config: cfg?.connectors?.openproject ?? {},
          paperclip: cfg?.connectors?.paperclip,
          dryRun: body?.dryRun !== false,
        } as any);
        res.writeHead((result as any).refused ? 409 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }


      // Housekeeping stubs built out: calendar/reminders, mockups,
      // approvals. Admin-token routes by default (fail-closed).
      {
        const calMatch = pathname.match(/^\/(?:api\/)?v1\/(calendar|reminders)(?:\/([^/]+))?$/);
        const mockMatch = pathname.match(/^\/(?:api\/)?v1\/mockups(?:\/([^/]+))?$/);
        const apprMatch = pathname.match(/^\/(?:api\/)?v1\/approvals(?:\/([^/]+)(\/decide)?)?$/);
        if (calMatch || mockMatch || apprMatch) {
          let body: any = {};
          if (req.method !== 'GET' && req.method !== 'DELETE') {
            try {
              const text = await this.readBody(req);
              if (text.trim()) body = this.parseJsonBody(text);
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: 'Invalid JSON in request body.', code: 'invalid_json' } }));
              return;
            }
          }
          const send = (status: number, payload: unknown) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
          };
          try {
            if (calMatch) {
              const svc = createCalendarService({ store: createDbCalendarStore(getDb()) });
              const isCal = calMatch[1] === 'calendar';
              const id = calMatch[2] ? decodeURIComponent(calMatch[2]) : null;
              if (!id && req.method === 'GET') {
                const url = new URL(req.url || '/', 'http://127.0.0.1');
                send(200, isCal
                  ? { events: svc.listEvents('default', { from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined }) }
                  : { reminders: svc.listReminders('default', { status: url.searchParams.get('status') ?? undefined }) });
              } else if (!id && req.method === 'POST') {
                send(201, isCal ? svc.createEvent('default', body) : svc.createReminder('default', body));
              } else if (id && req.method === 'GET') {
                send(200, isCal ? svc.getEvent('default', id) : svc.getReminder('default', id));
              } else if (id && (req.method === 'PATCH' || req.method === 'PUT')) {
                if (isCal) {
                  send(200, svc.updateEvent('default', id, body));
                } else if (body?.action === 'complete') {
                  send(200, svc.completeReminder('default', id));
                } else if (body?.action === 'snooze') {
                  send(200, svc.snoozeReminder('default', id, { until: body.until ?? body.snoozedUntil, minutes: body.minutes }));
                } else {
                  send(200, svc.updateReminder('default', id, body));
                }
              } else if (id && req.method === 'DELETE') {
                if (isCal) svc.deleteEvent('default', id); else svc.deleteReminder('default', id);
                send(200, { deleted: true });
              } else send(405, { error: { message: 'Method not allowed.', code: 'method_not_allowed' } });
              return;
            }
            if (mockMatch) {
              const svc = createMockupService({
                store: createDbMockupStore(getDb()),
                recordPreference: (input) => this.router.recordDesignerPreference(input as any),
              });
              const id = mockMatch[1] ? decodeURIComponent(mockMatch[1]) : null;
              if (!id && req.method === 'GET') send(200, { mockups: svc.listMockups('default') });
              else if (!id && req.method === 'POST') send(201, svc.createMockup('default', body?.spec ?? body));
              else if (id && req.method === 'GET') send(200, svc.getMockup('default', id));
              else if (id && (req.method === 'POST' || req.method === 'PATCH')) {
                send(200, await svc.decideMockup('default', id, body?.decision));
              } else send(405, { error: { message: 'Method not allowed.', code: 'method_not_allowed' } });
              return;
            }
            if (apprMatch) {
              const cfg = this.router.getConfig() as any;
              const delSvc = cfg?.delegation?.multica
                ? createDelegationService({ config: cfg.delegation, store: createDbDelegationStore(getDb()) })
                : undefined;
              const calSvc = createCalendarService({ store: createDbCalendarStore(getDb()) });
              const svc = createApprovalService({
                store: createDbApprovalStore(getDb()),
                config: cfg?.approvals,
                delegationService: delSvc,
                calendarService: calSvc,
              });
              const id = apprMatch[1] ? decodeURIComponent(apprMatch[1]) : null;
              if (!id && req.method === 'GET') {
                const approvals = svc.listApprovals('default');
                send(200, { approvals, needsUser: pendingApprovalsNeedsUser(approvals) });
              } else if (!id && req.method === 'POST') send(201, svc.createApproval('default', body));
              else if (id && !apprMatch[2] && req.method === 'GET') send(200, svc.getApproval('default', id));
              else if (id && apprMatch[2] && req.method === 'POST') send(200, await svc.decideApproval('default', id, body));
              else send(405, { error: { message: 'Method not allowed.', code: 'method_not_allowed' } });
              return;
            }
          } catch (err: any) {
            const status = err?.code === 'invalid_input' ? 400
              : err?.code === 'not_found' ? 404
              : err?.code === 'forbidden' ? 403
              : err?.code === 'conflict' || err?.code === 'expired' ? 409
              : err?.code === 'unconfigured' ? 503 : 500;
            if (status === 500) throw err;
            send(status, { error: { message: err.message, code: err.code } });
            return;
          }
        }
      }

      // Paperclip Integration Routes (`/v1/paperclip/*` & `/api/v1/paperclip/*`)
      if (pathname === '/v1/paperclip/whoami' || pathname === '/api/v1/paperclip/whoami') {
        const cfg = this.router.getConfig();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          userId: 'default',
          via: 'desktop-token',
          paperclipIntegrationEnabled: Boolean(cfg.integrations?.paperclip?.enabled),
          trustHeadersFrom: cfg.integrations?.paperclip?.trustHeadersFrom ?? 'scoped-key',
          egressPolicy: cfg.egressPolicy ?? 'allow-egress',
          rolling24hSpendUsd: getRollingSpendUsd(24, 'default'),
          maxDailySpendUsd: cfg.switchyard?.maxDailySpendUsd ?? null,
        }));
        return;
      }

      if (pathname === '/v1/paperclip/capabilities' || pathname === '/api/v1/paperclip/capabilities') {
        const cfg = this.router.getConfig();
        const upstreams = this.router.getUpstreams().map((u) => {
          const local = isLocalUpstream(u);
          return {
            id: u.id,
            name: u.name,
            type: u.type,
            isLocal: local,
            healthy: globalCircuitBreaker.getState(u.id) !== 'open',
            models: u.models || [],
            costPer1kTokens: getEffectiveCostPer1kTokens(u),
            estimatedLatencyMs: u.latencyMs ?? (local ? 750 : 1400),
          };
        });
        const paperclipPolicy = sanitizePaperclipIntegrationForDisplay(
          cfg.integrations?.paperclip
        ) ?? {
          enabled: false,
          hmacSigningConfigured: Boolean(
            process.env.PAPERCLIP_ELUVIX_HMAC_SECRET || process.env.ELUVIX_PAPERCLIP_HMAC_SECRET
          ),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          object: 'eluvix.switchyard.capabilities',
          egressPolicy: cfg.egressPolicy ?? 'allow-egress',
          strategy: cfg.switchyard?.strategy ?? cfg.strategy ?? 'cost-complexity',
          virtualModels: PAPERCLIP_VIRTUAL_MODELS,
          paperclipPolicy,
          upstreams,
        }));
        return;
      }

      if (pathname === '/v1/paperclip/health' || pathname === '/api/v1/paperclip/health') {
        const cfg = this.router.getConfig();
        let requestedBaseUrl: string | undefined;
        if (req.method === 'POST') {
          try {
            const body = this.parseJsonBody(await this.readBody(req));
            if (typeof body?.paperclipBaseUrl === 'string' && body.paperclipBaseUrl.trim()) {
              requestedBaseUrl = body.paperclipBaseUrl.trim();
            }
          } catch {}
        }
        const configuredBaseUrl = cfg.integrations?.paperclip?.paperclipBaseUrl;

        // L17 (C-M6 backport): a body-supplied paperclipBaseUrl that differs
        // from the configured one is only honoured for the admin token.
        // The chat token cannot currently reach this handler at all
        // (isDesktopAdminRoute returns true for paperclip/health, so the
        // gate above 403s it), so this is defense-in-depth — a
        // non-admin caller must not be able to point the health probe
        // (an SSRF-adjacent fetch) at an arbitrary host.
        if (requestedBaseUrl && !isAdminToken) {
          const configured = (configuredBaseUrl || 'http://127.0.0.1:3100').replace(/\/$/, '');
          if (requestedBaseUrl.replace(/\/$/, '') !== configured) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: false,
                baseUrl: configuredBaseUrl || 'http://127.0.0.1:3100',
                error: 'Forbidden: only the admin token may probe a Paperclip URL other than the configured one',
              })
            );
            return;
          }
        }

        const targetBaseUrl =
          requestedBaseUrl ||
          configuredBaseUrl ||
          'http://127.0.0.1:3100';
        const urlCheck = await validateUpstreamHttpEndpoint(targetBaseUrl, { allowLoopbackAndLan: true });
        if (!urlCheck.ok) {
          const isSyntax =
            urlCheck.reason?.includes('Invalid') || urlCheck.reason?.includes('Unsupported URL protocol');
          res.writeHead(isSyntax ? 400 : 403, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              baseUrl: targetBaseUrl,
              error: urlCheck.reason || 'Blocked unsafe Paperclip URL',
            })
          );
          return;
        }
        const parsed = new URL(targetBaseUrl);
        if (net.isIP(parsed.hostname) === 0) {
          try {
            const records = await dns.lookup(parsed.hostname, { all: true });
            for (const rec of records) {
              if (isBlockedSsrfHost(rec.address, { allowLoopbackAndLan: true })) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    ok: false,
                    baseUrl: targetBaseUrl,
                    error: `Resolved IP "${rec.address}" is blocked by SSRF policy`,
                  })
                );
                return;
              }
            }
          } catch {
            // Allow fetch below to report clean connectivity error
          }
        }
        const normalizedBaseUrl = targetBaseUrl.replace(/\/$/, '');
        const startedAt = Date.now();
        try {
          const healthRes = await fetch(`${normalizedBaseUrl}/api/health`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            redirect: 'manual',
            signal: AbortSignal.timeout(4000),
          });
          const latencyMs = Date.now() - startedAt;
          if (healthRes.status >= 300 && healthRes.status < 400) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: false,
                status: healthRes.status,
                latencyMs,
                baseUrl: normalizedBaseUrl,
                error: 'Redirect responses from Paperclip health endpoint are blocked',
              })
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: healthRes.ok,
              status: healthRes.status,
              latencyMs,
              baseUrl: normalizedBaseUrl,
            })
          );
        } catch (err: any) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              latencyMs: Date.now() - startedAt,
              baseUrl: normalizedBaseUrl,
              error: 'Paperclip health check failed',
            })
          );
        }
        return;
      }

      if ((pathname === '/v1/paperclip/classify' || pathname === '/api/v1/paperclip/classify') && req.method === 'POST') {
        const body = this.parseJsonBody(await this.readBody(req));
        const issueId = typeof body.issueId === 'string' ? body.issueId : undefined;
        const companyId = typeof body.companyId === 'string' ? body.companyId : undefined;
        const classification = classifyPaperclipTask({
          issueId,
          title: String(body.title || ''),
          description: typeof body.description === 'string' ? body.description : undefined,
          priority: body.priority,
          labels: Array.isArray(body.labels) ? body.labels.map(String) : undefined,
          sensitivity: body.sensitivity,
        });
        if (issueId) {
          recordPaperclipIssueClassification({
            issueId,
            userId: 'default',
            companyId,
            taskClass: classification.taskClass,
            title: String(body.title || ''),
            priority: typeof body.priority === 'string' ? body.priority : undefined,
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(classification));
        return;
      }

      if ((pathname === '/v1/paperclip/recommend-assignee' || pathname === '/api/v1/paperclip/recommend-assignee') && req.method === 'POST') {
        const body = this.parseJsonBody(await this.readBody(req));
        const task = {
          issueId: typeof body.task?.issueId === 'string' ? body.task.issueId : undefined,
          title: String(body.task?.title || ''),
          description: typeof body.task?.description === 'string' ? body.task.description : undefined,
          priority: body.task?.priority,
          labels: Array.isArray(body.task?.labels) ? body.task.labels.map(String) : undefined,
          sensitivity: body.task?.sensitivity,
          parentAssigneeAgentId:
            typeof body.task?.parentAssigneeAgentId === 'string'
              ? body.task.parentAssigneeAgentId
              : undefined,
        };
        const classification = classifyPaperclipTask(task);
        const companyId =
          typeof body.companyId === 'string'
            ? body.companyId
            : typeof body.task?.companyId === 'string'
            ? body.task.companyId
            : undefined;
        if (task.issueId) {
          recordPaperclipIssueClassification({
            issueId: task.issueId,
            userId: 'default',
            companyId,
            taskClass: classification.taskClass,
            title: task.title,
            priority: typeof task.priority === 'string' ? task.priority : undefined,
          });
        }
        const fleet = this.router.getUpstreams().map((u) => ({
          id: u.id,
          name: u.name,
          type: u.type,
          isLocal: isLocalUpstream(u),
          healthy: globalCircuitBreaker.getState(u.id) !== 'open',
          models: u.models || [],
          costPer1kTokens: getEffectiveCostPer1kTokens(u),
          estimatedLatencyMs: u.latencyMs ?? (isLocalUpstream(u) ? 750 : 1400),
        }));
        const candidates = (body.candidates || []) as PaperclipCandidateAgent[];
        const topN = typeof body.topN === 'number' && body.topN > 0 ? Math.min(20, body.topN) : undefined;
        const result = await evaluatePaperclipCandidateAssignments({
          router: this.router,
          task,
          candidates,
          fleet,
          userId: 'default',
          weights: body.weights,
          topN: topN ?? Math.max(5, candidates.length || 5),
          explore: Boolean(body.explore),
          exploreSeed: typeof body.exploreSeed === 'number' ? body.exploreSeed : undefined,
          useEmbeddings: typeof body.useEmbeddings === 'boolean' ? body.useEmbeddings : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if ((pathname === '/v1/paperclip/feedback' || pathname === '/api/v1/paperclip/feedback') && req.method === 'POST') {
        const body = this.parseJsonBody(await this.readBody(req));
        const result = resolveAndRecordPaperclipFeedback({
          userId: 'default',
          companyId: typeof body.companyId === 'string' ? body.companyId : undefined,
          issueId: String(body.issueId || ''),
          agentId: String(body.agentId || ''),
          runId: typeof body.runId === 'string' ? body.runId : undefined,
          task: body.task && typeof body.task === 'object' ? body.task : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          priority: body.priority,
          labels: Array.isArray(body.labels) ? body.labels.map(String) : undefined,
          sensitivity: body.sensitivity,
          taskClass: typeof body.taskClass === 'string' ? body.taskClass : undefined,
          success: Boolean(body.success),
          reopened: Boolean(body.reopened),
          outcomeStatus: typeof body.outcomeStatus === 'string' ? body.outcomeStatus : undefined,
          costUsd: typeof body.costUsd === 'number' ? body.costUsd : undefined,
          durationMs: typeof body.durationMs === 'number' ? body.durationMs : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      const pcUsageMatch = /^\/(?:api\/)?v1\/paperclip\/usage\/([^/]+)$/.exec(pathname);
      if (pcUsageMatch && req.method === 'GET') {
        const runId = decodeURIComponent(pcUsageMatch[1]);
        // Hunt-3 L-A4: 'default' no longer bypasses the user filter in
        // paperclip-store queries — the desktop daemon is the local
        // operator (loopback-bound, token-authenticated), so it uses the
        // intended 'admin' bypass for its usage view.
        const summary = getPaperclipUsageByCorrelation(runId, 'admin');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(summary));
        return;
      }

      if (pathname === '/v1/observability' || pathname === '/api/v1/observability') {
        if (req.method === 'GET') {
          const daysParam = parseInt(url.searchParams.get('days') || '90', 10);
          const safeDays = Number.isFinite(daysParam) && daysParam > 0 ? Math.min(3650, daysParam) : 90;
          const companyId = url.searchParams.get('companyId') || undefined;
          const dailyRollups = getTelemetryDailyRollups(safeDays, 'default', companyId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, data: { dailyRollups } }));
          return;
        }
        if (req.method === 'DELETE') {
          const olderThanParam = url.searchParams.get('olderThanDays');
          const olderThanDays = olderThanParam ? Math.max(1, parseInt(olderThanParam, 10) || 30) : 30;
          const pruned = pruneExpiredTelemetry(olderThanDays, 'default');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              pruned: { olderThanDays, ...pruned },
            })
          );
          return;
        }
      }

      // Not found
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Route ${pathname} not found on Eluvix Desktop`, type: 'invalid_request_error' } }));
    } catch (err: any) {
      // L-9: never return err.message verbatim — it can embed absolute
      // host paths and upstream text. Log the detail server-side with a
      // correlation id and return a generic message (validation errors
      // with a statusCode keep their safe message via safeErrorMessage).
      const correlationId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
      console.error(`[Eluvix Server Error] [${correlationId}]`, err);
      if (res.destroyed || res.writableEnded) return;
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
      const errType = status === 429 ? 'rate_limit_error' : 'api_error';
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: this.safeErrorMessage(err, `Internal Eluvix Error (ref ${correlationId})`),
            type: errType,
            ...(typeof err?.code === 'string' && typeof err?.statusCode === 'number' ? { code: err.code } : {}),
          },
        })
      );
    }
  }

  private async pipeWebStream(
    req: IncomingMessage,
    res: ServerResponse,
    stream: ReadableStream<Uint8Array>,
    status: number,
    headers: Record<string, string>
  ): Promise<void> {
    res.writeHead(status, headers);
    const reader = stream.getReader();
    let closed = false;
    req.on('close', () => {
      closed = true;
      try {
        reader.cancel();
      } catch {}
    });
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done || closed) break;
        res.write(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
      if (!closed && !res.writableEnded) res.end();
    }
  }

  private readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let overflow = false;
      let settled = false;

      const timer = setTimeout(() => {
        fail(Object.assign(new Error('Request body read timed out'), { statusCode: 408 }), true);
      }, BODY_READ_TIMEOUT_MS);
      timer.unref?.();

      const fail = (err: Error & { statusCode?: number }, destroy = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (destroy) {
          try {
            req.destroy();
          } catch {}
        }
        reject(err);
      };

      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          overflow = true;
          return;
        }
        if (!overflow) chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        if (overflow) {
          fail(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      });
      req.on('error', (err) => fail(err));
    });
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return this.readBodyBuffer(req).then((buf) => buf.toString('utf8'));
  }

  /**
   * Hunt-3 C-L22: malformed request JSON is a 400, not a 500. The outer
   * catch maps err.statusCode, so a SyntaxError here must carry one.
   * An empty body parses as {} (the same default the old `|| '{}'`
   * call sites already used).
   */
  private parseJsonBody(bodyStr: string): any {
    if (!bodyStr || !bodyStr.trim()) return {};
    try {
      return JSON.parse(bodyStr);
    } catch {
      const e: any = new Error('Malformed JSON in request body.');
      e.statusCode = 400;
      e.code = 'invalid_json';
      throw e;
    }
  }
}
