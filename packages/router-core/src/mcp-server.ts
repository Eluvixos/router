import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Eluvix,
  type RouterConfig,
  type ChatMessage,
  classifyPaperclipTask,
  recommendPaperclipAssignees,
  getPaperclipOutcomePriors,
  PAPERCLIP_VIRTUAL_MODELS,
  type PaperclipCandidateAgent,
  composeBriefing,
  calendarBriefingSection,
  approvalsBriefingSection,
  delegatedWorkReportSection,
  createCalendarService,
  createDbCalendarStore,
  detectCalendarConflicts,
  findFreeCalendarSlots,
  createApprovalService,
  createDbApprovalStore,
  createDelegationService,
  createDbDelegationStore,
  syncCalDavCalendar,
  syncIcsFeed,
} from './index.js';
import { getEffectiveCostPer1kTokens, isLocalUpstream, isVisionCapableUpstream } from './cost.js';
import { detectUpstreamModels } from './discovery.js';
import { getCachedAntigravityModels } from './antigravity-models.js';
import { getAppPaths } from './paths.js';
import { createContextProvider } from './context/index.js';
import { globalCircuitBreaker } from './circuit-breaker.js';
import type { RequestScope } from './context/types.js';
import { addMemoryItem, searchMemoryItems, getRollingSpendUsd, listBanditArms } from './db.js';
import { getVramArbiterStats } from './vram-arbiter.js';
import { gateTextForMemory, scanAndMaskPii, checkPromptHeuristics } from './guard.js';
// NOTE (rebase onto main 7589d53 / PR #39): hunt-3 L-A3's inline MCP
// memory-store scan is subsumed by phase (e)'s shared forced-strength
// gate — executeMemoryStore() routes every MCP memory write through
// gateTextForMemory(), which blocks injection fail-closed and redacts PII
// regardless of configured guard modes. The L-A3 imports
// (applyPrivacyGuard/scanAndMaskPii/validateChatPrompt) are therefore
// intentionally not re-added here.
import { clampMaxTokens, clampTemperature } from './sampling.js';
import { mintScopeManifest, projectSourceFields, type ScopeManifest } from './secretary/manifest.js';
import { checkToolGrant } from './secretary/assembler.js';
import { captureEpisodicBestEffort, getSecretaryMemoryCore } from './secretary/memory-core.js';
import { getAutonomyDefaults } from './secretary/console.js';
import { runEvalSuite, STARTER_GOLDEN_EVAL_SUITES } from './evals.js';
import { readCappedBytes, readCappedJson, readCappedText } from './fetch-policy.js';

export const ELUVIX_MCP_PROTOCOL_VERSION = '2025-06-18';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

export const ELUVIX_MCP_INSTRUCTIONS = [
  'Eluvix is a sovereign AI routing gateway, DLP/prompt-injection firewall, ComfyUI media synthesizer, and persistent memory fabric.',
  'Routing discipline: prefer `model: "auto"` to keep routine coding, classification, and drafting on $0.00 local engines (Ollama, Lemonade, RamaLama, vLLM) while escalating frontier tasks per Switchyard policy. Call `eluvix_explain_route` for a deterministic $0.00 dry-run before dispatching costly prompts.',
  'Privacy hygiene: call `eluvix_privacy_scrub` before sending untrusted or sensitive workspace text to external services.',
  'Local media & audio I/O (stdio sessions): pass `output_dir` or `output_path` to `eluvix_generate_media` and `eluvix_transcribe_or_speak` (`mode: "speak"`), and `audio_path` for `mode: "transcribe"`, to exchange local sandboxed file paths without bloating context with multi-megabyte base64.',
  'Memory discipline: `eluvix_memory_query` searches user-scoped long-term memories; `eluvix_memory_store` and `eluvix_multica_memory_store` enforce the forced T5 gate (injection blocked fail-closed, PII redacted).',
].join(' ');

/**
 * Maximum decoded audio payload for `eluvix_transcribe_or_speak`
 * (hunt-3 L-A12): 25 MiB. The tool used to decode an unbounded base64
 * argument into a buffer (memory exhaustion via a huge argument). The
 * base64 length is checked before decoding so the allocation itself is
 * bounded. Follows the clamp pattern of `top_k` (1–25) and
 * `window_hours` (1–720) in the same file.
 */
export const MAX_MCP_TRANSCRIBE_AUDIO_BYTES = 25 * 1024 * 1024;

const ALLOWED_LOCAL_AUDIO_EXTENSIONS: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.aac': 'audio/aac',
};

const CONTENT_TYPE_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'model/gltf-binary': '.glb',
};

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

export interface EluvixMcpContext {
  router: Eluvix;
  config: RouterConfig;
  scope?: Partial<RequestScope>;
  hops?: number;
  proxyBaseUrl?: string;
  signal?: AbortSignal;
  /**
   * Enables reading local audio files (`audio_path`) and writing synthesized media/audio
   * inside the media sandbox (`output_path` / `output_dir`). Only enabled for local stdio
   * sessions; Streamable-HTTP remote gateways MUST keep this false.
   */
  allowLocalFileIo?: boolean;
  /** Optional override directory for sandboxed `output_path` / `output_dir` writes. */
  mediaSandboxDir?: string;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
  annotations?: McpToolAnnotations;
}

export const ELUVIX_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'eluvix_route_chat',
    description:
      'Route a chat or reasoning prompt through the Eluvix Switchyard L7 balancer, Speculative Cascade, Thompson Bandit, PromptGuard, and PrivacyGuard.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'User message prompt to route.' },
        system: { type: 'string', description: 'Optional system instruction.' },
        model: {
          type: 'string',
          description: 'Target model or virtual alias (default: "auto").',
        },
        temperature: { type: 'number', description: 'Optional sampling temperature, clamped to 0.0 - 2.0.' },
        max_tokens: { type: 'number', description: 'Optional maximum completion tokens, clamped to 1 - 131072.' },
      },
      required: ['prompt'],
    },
    annotations: {
      title: 'Route Chat Completion',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_generate_media',
    description:
      'Synthesize sovereign images, videos, or 3D meshes via configured local ComfyUI workflows (Flux, SDXL, Wan 2.1, Hunyuan3D) with Cooperative GPU VRAM Arbitration. In local stdio sessions, prefer passing `output_dir` or `output_path` inside the media sandbox so files are written directly to disk and absolute paths returned without base64 bloat.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Positive synthesis prompt.' },
        negative_prompt: { type: 'string', description: 'Optional negative prompt.' },
        size: { type: 'string', description: 'Dimensions WxH, e.g. "1024x1024".' },
        n: { type: 'integer', minimum: 1, maximum: 4, description: 'Number of outputs (1-4, default: 1).' },
        steps: { type: 'number', description: 'Optional sampler step count.' },
        cfg: { type: 'number', description: 'Optional CFG guidance scale.' },
        seed: { type: 'integer', description: 'Optional deterministic seed.' },
        quality: { type: 'string', enum: ['standard', 'hd'], description: 'Quality preset ("standard" or "hd").' },
        model: { type: 'string', description: 'Optional checkpoint override.' },
        output_path: {
          type: 'string',
          description:
            'Local stdio only (n=1): exact output file path inside the Eluvix media sandbox (relative paths resolve against the sandbox root).',
        },
        output_dir: {
          type: 'string',
          description:
            'Local stdio only: directory inside the Eluvix media sandbox into which unique output files are written.',
        },
        include_inline_image: {
          type: 'boolean',
          description: 'When true, also attach MCP image content blocks for generated raster images.',
        },
      },
      required: ['prompt'],
    },
    annotations: {
      title: 'Generate Local Media',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_transcribe_or_speak',
    description:
      'Execute sovereign Speech-to-Text (`mode: "transcribe"`) or Text-to-Speech (`mode: "speak"`) via local Whisper / Kokoro / Piper upstreams. In local stdio sessions, prefer `audio_path` for `transcribe` and `output_path` or `output_dir` for `speak` to avoid base64 payloads.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['speak', 'transcribe'],
          description: 'Audio operation: "speak" (TTS) or "transcribe" (STT).',
        },
        text: { type: 'string', description: 'Text input when mode="speak".' },
        audio_path: {
          type: 'string',
          description: 'Local stdio only: path to a local audio file (.wav, .mp3, .m4a, .ogg, .flac, .webm) when mode="transcribe". Preferred over audio_base64.',
        },
        audio_base64: {
          type: 'string',
          description: 'Base64-encoded audio payload when mode="transcribe" and audio_path is omitted (max 25 MiB decoded).',
        },
        output_path: {
          type: 'string',
          description: 'Local stdio only: sandboxed destination WAV path when mode="speak".',
        },
        output_dir: {
          type: 'string',
          description: 'Local stdio only: sandboxed destination directory for auto-named WAV when mode="speak".',
        },
        filename: { type: 'string', description: 'Optional audio filename hint (default: "audio.wav").' },
        voice: { type: 'string', description: 'Optional voice ID for TTS (default: "af_heart").' },
        language: { type: 'string', description: 'Optional ISO-639-1 language hint for STT.' },
        model: { type: 'string', description: 'Optional audio model override.' },
      },
      required: ['mode'],
    },
    annotations: {
      title: 'Transcribe or Synthesize Speech',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_explain_route',
    description:
      'Perform a deterministic $0.00 dry-run simulation of how Eluvix will classify, guard, filter, and rank upstreams for a given prompt without invoking any model.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Candidate prompt to simulate.' },
        model: { type: 'string', description: 'Requested model name (default: "auto").' },
      },
      required: ['prompt'],
    },
    annotations: {
      title: 'Explain Route (Dry Run)',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_list_models',
    description:
      'List all configured local/cloud upstreams, aggregated models, virtual tier aliases, vision capabilities, and $0.00 vs per-1k token pricing. Pass `probe: true` to live-query local engines (Ollama, Lemonade, vLLM, ComfyUI, Antigravity) for loaded models.',
    inputSchema: {
      type: 'object',
      properties: {
        probe: {
          type: 'boolean',
          description: 'When true, probe configured engines in parallel for live loaded models (default: false).',
        },
        include_virtual: {
          type: 'boolean',
          description: 'Include virtual routing aliases (`auto`, `eluvix/*`). Default: true.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Per-upstream probe timeout in milliseconds when probe=true (500-15000, default: 3000).',
        },
      },
    },
    annotations: {
      title: 'List Configured & Live Models',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_privacy_scrub',
    description:
      'Scan text with the Eluvix PrivacyGuard (API keys, emails, SSNs, credit cards, IPs, phones, plus configured custom patterns) and PromptGuard heuristics, returning redacted text and a `safe_for_cloud` verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to scan and redact.' },
        redaction_style: {
          type: 'string',
          enum: ['token', 'asterisk', 'hash'],
          description: 'Replacement style for redacted values (default from policy or "token").',
        },
        check_injection: {
          type: 'boolean',
          description: 'Also run heuristic prompt-injection detection (default: true).',
        },
        whitelist: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of exact tokens exempted from PII redaction.',
        },
      },
      required: ['text'],
    },
    annotations: {
      title: 'Scrub PII & Scan Prompt Injection',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_embeddings',
    description:
      'Generate embeddings through the Eluvix Sovereign Embeddings router with PrivacyGuard scrubbing, local/cloud failover, and optional Matryoshka dimension pinning.',
    inputSchema: {
      type: 'object',
      properties: {
        input: {
          description: 'Text string or non-empty array of strings to embed.',
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        model: { type: 'string', description: 'Optional embedding model name (default: "auto").' },
        dimensions: { type: 'integer', minimum: 1, description: 'Optional Matryoshka output vector dimension.' },
      },
      required: ['input'],
    },
    annotations: {
      title: 'Generate Embeddings',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_rerank',
    description:
      'Rerank candidate documents against a query via configured cross-encoder upstreams or the local sovereign BM25/phrase scorer.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        documents: {
          type: 'array',
          items: { type: 'string' },
          description: 'Candidate document strings to rank.',
        },
        model: { type: 'string', description: 'Optional reranker model override.' },
        top_n: { type: 'integer', minimum: 1, description: 'Optional maximum ranked items to return.' },
      },
      required: ['query', 'documents'],
    },
    annotations: {
      title: 'Rerank Documents',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_run_eval',
    description:
      'Run a built-in Eluvix Golden Routing & Security Eval Suite against the active router policy (defaults to $0.00 deterministic dry-run mode).',
    inputSchema: {
      type: 'object',
      properties: {
        suite_id: {
          type: 'string',
          description:
            'Starter eval suite ID (`sovereign-safety-and-tiering`, `vendor-alias-and-multimodal`, or `paperclip-org-governance`).',
        },
        mode: {
          type: 'string',
          enum: ['dry-run', 'live'],
          description: 'Execution mode (default: "dry-run").',
        },
      },
    },
    annotations: {
      title: 'Run Golden Eval Suite',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_memory_query',
    description:
      'Recall user-scoped semantic and BM25 memories stored in the Eluvix sovereign memory fabric.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string.' },
        top_k: { type: 'number', description: 'Maximum memories to return (default: 5).' },
      },
      required: ['query'],
    },
    annotations: {
      title: 'Query Sovereign Memory',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_memory_store',
    description:
      'Store a durable user-scoped fact, preference, or architectural note into the Eluvix sovereign memory fabric. Every write passes the forced-strength T5 response gate (shared with Multica transcript ingestion): injection is blocked fail-closed and never stored, PII is redacted and the redacted form stored — regardless of the configured guard modes.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Memory text to persist.' },
        level: {
          type: 'string',
          enum: ['L0', 'L1', 'L2'],
          description: 'Memory tier level (default: "L1").',
        },
      },
      required: ['content'],
    },
    annotations: {
      title: 'Store Memory (T5-Gated)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_multica_memory_store',
    description:
      'Store a durable user-scoped memory from a Multica run into the Eluvix sovereign memory fabric, stamped with the Multica issue/run/agent provenance line (same convention as transcript ingestion). The write passes the same forced-strength T5 response gate: injection — including injection smuggled inside a provenance field — is blocked fail-closed, PII is redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Memory text to persist.' },
        level: {
          type: 'string',
          enum: ['L0', 'L1', 'L2'],
          description: 'Memory tier level (default: "L1").',
        },
        issue_key: {
          type: 'string',
          description: 'Multica issue key, e.g. "MUL-123" (required).',
        },
        run_id: { type: 'string', description: 'Multica run id, e.g. "run-1".' },
        agent: {
          type: 'string',
          description: 'Agent name that produced the memory (default: "unassigned").',
        },
      },
      required: ['content', 'issue_key'],
    },
    annotations: {
      title: 'Store Multica Run Memory (T5-Gated)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_cluster_telemetry',
    description:
      'Inspect live Eluvix cluster telemetry: Cooperative GPU VRAM Arbiter state, user-scoped rolling cloud spend USD, Thompson Bandit posteriors, and configured upstream health.',
    inputSchema: {
      type: 'object',
      properties: {
        window_hours: {
          type: 'number',
          description: 'Rolling spend window in hours (1-720, default: 24).',
        },
      },
    },
    annotations: {
      title: 'Cluster Telemetry & Spend',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'switchyard_capabilities',
    description:
      'Inspect Switchyard fleet capabilities: upstreams, virtual tier models, local/cloud egress class, health, and cost per 1k tokens.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      title: 'Switchyard Fleet Capabilities',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'switchyard_classify_task',
    description:
      'Classify a task or Paperclip issue into modality, complexity, sensitivity, and suggested Switchyard tier.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
        labels: { type: 'array', items: { type: 'string' } },
      },
      required: ['title'],
    },
    annotations: {
      title: 'Classify Task for Switchyard Tier',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'switchyard_explain_route',
    description:
      'Dry-run Switchyard routing with optional Paperclip priority and sensitivity signals.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        model: { type: 'string' },
        priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
        sensitivity: { type: 'string', enum: ['public', 'internal', 'confidential'] },
      },
      required: ['prompt'],
    },
    annotations: {
      title: 'Explain Switchyard Route',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'switchyard_recommend_assignee',
    description:
      'Rank candidate employee agents for a task using Switchyard capability fit, cost, latency, load, and sensitivity.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          description: 'Task specification to assign.',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            priority: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
            labels: { type: 'array', items: { type: 'string' } },
            sensitivity: { type: 'string', enum: ['public', 'internal', 'confidential'] },
          },
          required: ['title'],
        },
        candidates: {
          type: 'array',
          description: 'Candidate employee agents to evaluate and rank.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              role: { type: 'string' },
              title: { type: 'string' },
              capabilities: { type: 'string' },
              adapterType: { type: 'string' },
              model: { type: 'string' },
              status: { type: 'string' },
              budgetMonthlyCents: { type: 'number' },
              spentMonthlyCents: { type: 'number' },
              openIssueCount: { type: 'number' },
              egressPolicy: { type: 'string', enum: ['local-only', 'cloud-ok', 'hybrid'] },
              supportedModalities: { type: 'array', items: { type: 'string' } },
              maxTier: {
                type: 'string',
                enum: ['fast-local', 'code-specialist', 'heavy-reasoning', 'frontier-verified'],
              },
              isEluvixAuto: { type: 'boolean' },
            },
            required: ['id', 'name'],
          },
        },
        topN: { type: 'number', description: 'Optional limit on returned recommendations.' },
      },
      required: ['task', 'candidates'],
    },
    annotations: {
      title: 'Recommend Task Assignee',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_secretary_briefing',
    description:
      'Compose the Secretary executive briefing (progress + delegated work + calendar + pending approvals). Defaults to peek=true (non-destructive).',
    inputSchema: {
      type: 'object',
      properties: {
        peek: { type: 'boolean', description: 'When true (default), do not advance the last-report delta timestamp.' },
        timezone: { type: 'string', description: 'Optional IANA timezone override (e.g. America/Chicago).' },
        since: { type: 'string', description: 'Optional ISO-8601 delta bound.' },
      },
    },
    annotations: {
      title: 'Secretary Executive Briefing',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_secretary_calendar',
    description:
      'List local events, create a calendar event, detect scheduling conflicts, find free workday slots, or trigger CalDAV / .ics synchronization for the Secretary persona.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'sync', 'conflicts', 'free_slots'], description: 'Operation to perform.' },
        from: { type: 'string', description: 'ISO-8601 start bound (for list/conflicts/free_slots).' },
        to: { type: 'string', description: 'ISO-8601 end bound (for list/conflicts/free_slots).' },
        title: { type: 'string', description: 'Event title (for create).' },
        startsAt: { type: 'string', description: 'ISO-8601 start timestamp (for create).' },
        endsAt: { type: 'string', description: 'Optional ISO-8601 end timestamp (for create).' },
        location: { type: 'string', description: 'Optional location (for create).' },
        direction: { type: 'string', enum: ['pull', 'bidirectional'], description: 'Sync direction (for sync).' },
        durationMinutes: { type: 'number', description: 'Minimum slot duration in minutes (for free_slots, default 30).' },
        timezone: { type: 'string', description: 'IANA timezone (for free_slots, e.g. America/Chicago).' },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Secretary Calendar',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'eluvix_secretary_reminders',
    description:
      'Manage Secretary reminders: list, create (with optional recurrence), complete (advances recurring reminders), or snooze.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'complete', 'snooze'] },
        id: { type: 'string', description: 'Reminder id (for complete/snooze).' },
        title: { type: 'string', description: 'Reminder title (for create).' },
        dueAt: { type: 'string', description: 'ISO-8601 due timestamp (for create).' },
        recurrence: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'monthly'] },
        minutes: { type: 'number', description: 'Snooze duration in minutes (for snooze).' },
        status: { type: 'string', enum: ['pending', 'done'] },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Secretary Reminders',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_secretary_approvals',
    description:
      'List pending approval requests or propose a new payload-hashed approval for human review. Cannot bypass tap-to-approve.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'propose'] },
        status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'executed', 'failed', 'expired'] },
        kind: { type: 'string', description: 'Approval action kind (for propose).' },
        title: { type: 'string', description: 'Human-readable title (for propose).' },
        payload: { type: 'object', description: 'Structured action payload (for propose).' },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Secretary Approvals Queue',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'eluvix_secretary_memory',
    description:
      'Secretary memory core (Phase 1b), propose-only: propose a semantic candidate or procedural rule for tap promotion, list the promotion queue, or list the debrief backlog. Decide/promote/forget are tap-only and deliberately have no MCP tool.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['propose-candidate', 'propose-rule', 'list-candidates', 'list-debrief', 'extract'] },
        scope: { type: 'string', description: 'Secretary scope (default personal).' },
        subject: { type: 'string' },
        predicate: { type: 'string' },
        object: { type: 'string' },
        confidence: { type: 'number' },
        ruleKey: { type: 'string' },
        ruleText: { type: 'string' },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Secretary Memory (propose-only)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
];

export const ELUVIX_MCP_RESOURCES = [
  {
    uri: 'eluvix://topology/upstreams',
    name: 'Eluvix Sanitized Upstream Topology',
    description: 'Configured local and cloud inference upstreams (API keys redacted).',
    mimeType: 'application/json',
  },
  {
    uri: 'eluvix://telemetry/vram-arbiter',
    name: 'Cooperative GPU VRAM Arbiter State',
    description: 'Active in-flight GPU workloads and cooperative Ollama/ComfyUI eviction counters.',
    mimeType: 'application/json',
  },
  {
    uri: 'eluvix://telemetry/bandit-arms',
    name: 'Contextual Thompson Bandit Posteriors',
    description: 'Online alpha/beta success posteriors and EWMA TTFT telemetry per complexity tier.',
    mimeType: 'application/json',
  },
  {
    uri: 'eluvix://telemetry/cluster',
    name: 'Sovereign Cluster Telemetry & Host VRAM/Shmem Snapshot',
    description: 'Cluster egress policy, strategy, host Shmem/GPU telemetry, VRAM arbiter, and 24h spend.',
    mimeType: 'application/json',
  },
  {
    uri: 'eluvix://observability/spend',
    name: 'Eluvix Rolling Cost & Budget Guardrail Summary',
    description: '24-hour and 30-day rolling USD spend along with configured Switchyard budget caps.',
    mimeType: 'application/json',
  },
  {
    uri: 'eluvix://config/topology',
    name: 'Redacted Eluvix Router Topology Configuration',
    description: 'Sanitized RouterConfig JSON snapshot with upstream, memory, knowledge, and webhook secrets redacted.',
    mimeType: 'application/json',
  },
  {
    uri: 'eluvix://briefing/latest',
    name: 'Secretary Latest Briefing (Peek)',
    description: 'Non-destructive executive briefing snapshot (progress, delegated work, calendar, pending approvals).',
    mimeType: 'application/json',
  },
];

export const ELUVIX_MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'eluvix://route-explain/{prompt}',
    name: 'Switchyard Dry-Run Route Explanation',
    description: 'Deterministically simulate how Switchyard classifies, guards, and ranks upstreams for a URL-encoded prompt.',
    mimeType: 'application/json',
  },
];

export interface McpSamplingMessage {
  role: 'user' | 'assistant';
  content: { type: 'text'; text: string };
}

export interface McpSamplingRequestOptions {
  id?: string | number;
  messages: McpSamplingMessage[];
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  includeContext?: 'none' | 'thisServer' | 'allServers';
  modelPreferences?: {
    hints?: Array<{ name: string }>;
    costPriority?: number;
    speedPriority?: number;
    intelligencePriority?: number;
  };
}

/**
 * Builds a standards-compliant MCP `2025-06-18` server->client `sampling/createMessage`
 * JSON-RPC 2.0 request for bidirectional agent-assisted workflows.
 */
export function buildMcpSamplingRequest(options: McpSamplingRequestOptions): JsonRpcRequest {
  return {
    jsonrpc: '2.0',
    id: options.id ?? `sampling-${Date.now()}`,
    method: 'sampling/createMessage',
    params: {
      messages: options.messages,
      maxTokens: Math.max(1, Math.min(32_768, Math.floor(Number(options.maxTokens) || 512))),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
      includeContext: options.includeContext ?? 'thisServer',
      ...(options.modelPreferences ? { modelPreferences: options.modelPreferences } : {}),
    },
  };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: any
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function mcpTextResult(payload: unknown, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Resolve the sandbox root directory for local MCP media & TTS outputs. */
export function resolveMcpMediaSandboxDir(ctx: EluvixMcpContext): string {
  if (ctx.mediaSandboxDir) return ctx.mediaSandboxDir;
  if (process.env.ELUVIX_MCP_MEDIA_DIR) return process.env.ELUVIX_MCP_MEDIA_DIR;
  return path.join(getAppPaths('eluvix').dataDir, 'mcp-media');
}

function lstatExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Confines writes to `sandboxRoot` while defeating `../` traversal, broken symlinks,
 * and symlinks pointing outside the sandbox root.
 */
export function resolveSandboxedWritePath(
  rawPath: string,
  sandboxRoot: string,
  mode: 'file' | 'dir'
): string {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error(`Invalid output path: must be a non-empty string without NUL bytes.`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Invalid output path: path is empty.');
  }

  fs.mkdirSync(sandboxRoot, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(sandboxRoot);

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realRoot, trimmed);

  let anc = candidate;
  const tailParts: string[] = [];
  while (true) {
    const lst = lstatExists(anc);
    if (lst) {
      if (lst.isSymbolicLink() && !fs.existsSync(anc)) {
        throw new Error(`Refusing broken symlink along output path: ${trimmed}`);
      }
      break;
    }
    const parent = path.dirname(anc);
    if (parent === anc) break;
    tailParts.unshift(path.basename(anc));
    anc = parent;
  }

  const realAnc = fs.realpathSync(anc);
  const resolvedCandidate = tailParts.length > 0 ? path.join(realAnc, ...tailParts) : realAnc;

  const insideSandbox =
    resolvedCandidate === realRoot || resolvedCandidate.startsWith(realRoot + path.sep);
  if (!insideSandbox) {
    throw new Error(
      `Output path "${trimmed}" is outside the Eluvix MCP media sandbox (${realRoot}). Pass a relative path or a path inside ${realRoot}.`
    );
  }

  if (mode === 'file') {
    if (resolvedCandidate === realRoot) {
      throw new Error('output_path must name a file inside the sandbox, not the sandbox directory itself.');
    }
    const existing = lstatExists(resolvedCandidate);
    if (existing && existing.isDirectory()) {
      throw new Error(`output_path "${trimmed}" points to an existing directory; pass output_dir instead.`);
    }
    fs.mkdirSync(path.dirname(resolvedCandidate), { recursive: true, mode: 0o700 });
  } else {
    const existing = lstatExists(resolvedCandidate);
    if (existing && !existing.isDirectory()) {
      throw new Error(`output_dir "${trimmed}" points to an existing file.`);
    }
    fs.mkdirSync(resolvedCandidate, { recursive: true, mode: 0o700 });
  }

  return resolvedCandidate;
}

function isUnderDirectory(target: string, parentDir: string): boolean {
  const normTarget = target.endsWith(path.sep) ? target : target + path.sep;
  const normParent = parentDir.endsWith(path.sep) ? parentDir : parentDir + path.sep;
  return target === parentDir || normTarget.startsWith(normParent);
}

/**
 * Safely reads a local audio file for `eluvix_transcribe_or_speak` (`mode: "transcribe"`),
 * enforcing audio file extension, size <= 25 MiB, regular file check, and blocking sensitive system/config dirs.
 */
function readLocalAudioFile(rawPath: string): {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
} {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('Argument "audio_path" must be a valid local file path.');
  }
  const abs = path.resolve(rawPath.trim());
  if (!fs.existsSync(abs)) {
    throw new Error(`Audio file does not exist: ${rawPath}`);
  }
  const realPath = fs.realpathSync(abs);

  const deniedDirs = ['/etc', '/proc', '/sys', '/dev'];
  const configDir = getAppPaths('eluvix').configDir;
  if (fs.existsSync(configDir)) {
    try {
      deniedDirs.push(fs.realpathSync(configDir));
    } catch {
      deniedDirs.push(path.resolve(configDir));
    }
  }
  for (const denied of deniedDirs) {
    if (isUnderDirectory(realPath, denied)) {
      throw new Error(`Refusing to read audio_path inside restricted directory: ${denied}`);
    }
  }
  const normalizedFwd = realPath.replace(/\\/g, '/');
  if (/\/(?:\.ssh|\.gnupg|\.aws)(?:\/|$)/.test(normalizedFwd)) {
    throw new Error('Refusing to read audio_path inside sensitive credential directory.');
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new Error(`audio_path must point to a regular file: ${rawPath}`);
  }
  if (stat.size <= 0) {
    throw new Error(`audio_path file is empty: ${rawPath}`);
  }
  if (stat.size > MAX_MCP_TRANSCRIBE_AUDIO_BYTES) {
    throw new Error(
      `Audio file at audio_path exceeds the ${MAX_MCP_TRANSCRIBE_AUDIO_BYTES / (1024 * 1024)} MiB audio limit.`
    );
  }

  const ext = path.extname(realPath).toLowerCase();
  const mimeType = ALLOWED_LOCAL_AUDIO_EXTENSIONS[ext];
  if (!mimeType) {
    throw new Error(
      `Unsupported audio extension "${ext || '(none)'}" for audio_path. Supported: ${Object.keys(ALLOWED_LOCAL_AUDIO_EXTENSIONS).join(', ')}.`
    );
  }

  const buf = fs.readFileSync(realPath);
  return {
    bytes: new Uint8Array(buf),
    filename: path.basename(realPath),
    mimeType,
  };
}

function inferMediaExtension(item: Record<string, any>): string {
  const ct = typeof item.content_type === 'string' ? item.content_type.toLowerCase().split(';')[0].trim() : '';
  if (ct && CONTENT_TYPE_TO_EXT[ct]) {
    return CONTENT_TYPE_TO_EXT[ct];
  }
  if (typeof item.filename === 'string') {
    const ext = path.extname(item.filename).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  }
  return '.png';
}

/** Strip control characters, trim, and cap a caller-supplied provenance field. */
function sanitizeProvenanceField(value: unknown, maxLen = 120): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || undefined;
}

/**
 * The one gated memory-write path for every MCP tool that stores memory
 * (phase e). The text — including any provenance line, so injection
 * smuggled inside a provenance field is caught too — passes the shared
 * forced-strength T5 gate (`gateTextForMemory`, same code path as
 * Multica transcript ingestion): injection is blocked fail-closed and
 * never stored, PII is redacted and the redacted form stored. There is
 * no raw write path: a disabled or neutered guard config cannot disarm
 * this gate.
 */
function executeMemoryStore(
  args: Record<string, any>,
  ctx: EluvixMcpContext,
  userId: string,
  provenance?: { line: string; meta: Record<string, string> }
) {
  const rawContent = typeof args.content === 'string' ? args.content.trim() : '';
  if (!rawContent) {
    return mcpTextResult({ error: 'Argument "content" must be a non-empty string.' }, true);
  }
  const textToGate = provenance ? `${provenance.line}\n${rawContent}` : rawContent;
  const gated = gateTextForMemory(textToGate, {
    promptGuard: ctx.config.promptGuard,
    privacyGuard: ctx.config.privacyGuard,
  });
  if (gated.action === 'blocked') {
    return mcpTextResult(
      {
        action: 'blocked',
        error: 'Memory write blocked by the response guard: injection detected.',
        rules: gated.rules,
      },
      true
    );
  }
  const level = args.level === 'L0' || args.level === 'L1' || args.level === 'L2' ? args.level : 'L1';
  const stored = addMemoryItem({
    userId,
    level,
    content: gated.text,
    metadata: { source: 'mcp_tool', ...(provenance ? provenance.meta : {}) },
  });
  captureEpisodicBestEffort({
    ownerId: userId,
    scope: typeof args.scope === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(args.scope) ? args.scope : 'personal',
    source: 'mcp-memory-store',
    text: gated.text,
    legacyId: stored?.id,
  });
  return mcpTextResult({
    stored: Boolean(stored),
    action: gated.action,
    rules: gated.rules,
    item: stored
      ? { id: stored.id, uri: stored.uri, level: stored.level, created_at: stored.created_at }
      : null,
  });
}

async function executeMcpToolCall(
  toolName: string,
  args: Record<string, any>,
  ctx: EluvixMcpContext
) {
  const incomingHops = ctx.hops ?? 0;
  if (incomingHops >= 3) {
    return mcpTextResult(
      {
        error: `MCP recursion loop blocked (x-eluvix-hops=${incomingHops} >= 3).`,
        code: 'max_hops_exceeded',
      },
      true
    );
  }
  const nextHops = incomingHops + 1;
  const userId = ctx.scope?.userId || 'default';
  const effectiveScope: RequestScope = {
    userId,
    sessionId: ctx.scope?.sessionId,
    origin: ctx.scope?.origin || 'client',
  };
  // Secretary manifest gate for MCP secretary tools (Phase 1a): mint
  // from the proved MCP credential scopes (absent scopes = trusted
  // local stdio, legacy '*') and check the tool grant before running.
  const secretaryManifestGate = (
    scope: string,
    tool: string
  ): { manifest: ScopeManifest } | { refusal: string } => {
    try {
      const { manifest } = mintScopeManifest({
        identity: { userId, scopes: ctx.scope?.scopes ?? ['*'] },
        scope,
        autonomyDefaults: getAutonomyDefaults(userId).overrides,
        signingKey: (ctx.config as any)?.secretary?.manifestSigningKey,
      });
      const verdict = checkToolGrant(manifest, tool);
      if (!verdict.allowed) {
        return { refusal: `${verdict.message} (code=${verdict.code}, action=${verdict.action})` };
      }
      return { manifest };
    } catch (err) {
      return { refusal: err instanceof Error ? err.message : 'manifest mint failed' };
    }
  };

  switch (toolName) {
    case 'eluvix_secretary_briefing': {
      const gate = secretaryManifestGate('briefing', 'briefing_get');
      if ('refusal' in gate) return mcpTextResult({ error: gate.refusal }, true);
      try {
        const { getDb } = await import('./db.js');
        const db = getDb();
        const isPeek = args.peek !== false;
        const timeZone =
          typeof args.timezone === 'string' && args.timezone.trim()
            ? args.timezone.trim()
            : ctx.config?.briefings?.timezone ?? ctx.config?.calendar?.timezone;
        const calSvc = createCalendarService({ store: createDbCalendarStore(db) });
        const delSvc = createDelegationService({
          config: ctx.config?.delegation,
          store: createDbDelegationStore(db),
        });
        const aprSvc = createApprovalService({
          store: createDbApprovalStore(db),
          config: ctx.config?.approvals,
          delegationService: ctx.config?.delegation?.multica ? delSvc : undefined,
          calendarService: calSvc,
        });
        const briefing = await composeBriefing({
          config: ctx.config?.briefings,
          manifest: gate.manifest,
          userId,
          captureEpisodic: !isPeek,
          assemblerAudit: (event) => ctx.router.auditAssemblerEvent(event),
          progressReport: () =>
            ctx.router.progressReport({
              userId,
              scopes: ctx.scope?.scopes ?? ['*'],
              manifest: gate.manifest,
              commitSince: !isPeek,
              timeZone,
              ...(typeof args.since === 'string' ? { since: args.since || null } : {}),
            }),
          calendar: async () => calendarBriefingSection(calSvc, userId, new Date(), { timeZone }),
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
        });
        return mcpTextResult(briefing);
      } catch (err) {
        return mcpTextResult({ error: err instanceof Error ? err.message : 'briefing failed' }, true);
      }
    }
    case 'eluvix_secretary_calendar': {
      const calTool =
        args.action === 'create'
          ? 'calendar_create_event'
          : args.action === 'sync'
            ? 'calendar_sync'
            : args.action === 'free_slots'
              ? 'calendar_find_free_slots'
              : 'calendar_list';
      const gate = secretaryManifestGate('personal', calTool);
      if ('refusal' in gate) return mcpTextResult({ error: gate.refusal }, true);
      try {
        const { getDb } = await import('./db.js');
        const svc = createCalendarService({ store: createDbCalendarStore(getDb()) });
        if (args.action === 'list') {
          return mcpTextResult({
            events: projectSourceFields(
              gate.manifest,
              'calendar',
              svc.listEvents(userId, {
                from: typeof args.from === 'string' ? args.from : undefined,
                to: typeof args.to === 'string' ? args.to : undefined,
              }) as unknown as Array<Record<string, unknown>>
            ),
          });
        }
        if (args.action === 'conflicts') {
          const events = svc.listEvents(userId, {
            from: typeof args.from === 'string' ? args.from : undefined,
            to: typeof args.to === 'string' ? args.to : undefined,
            limit: 200,
          });
          const conflicts = detectCalendarConflicts(events).map((c) => ({
            ...c,
            eventA: projectSourceFields(gate.manifest, 'calendar', [c.eventA as unknown as Record<string, unknown>])[0],
            eventB: projectSourceFields(gate.manifest, 'calendar', [c.eventB as unknown as Record<string, unknown>])[0],
          }));
          return mcpTextResult({ conflicts });
        }
        if (args.action === 'free_slots') {
          const slots = findFreeCalendarSlots(svc, userId, {
            from: typeof args.from === 'string' ? args.from : undefined,
            to: typeof args.to === 'string' ? args.to : undefined,
            durationMinutes: typeof args.durationMinutes === 'number' ? args.durationMinutes : undefined,
            timeZone: typeof args.timezone === 'string' ? args.timezone : ctx.config?.calendar?.timezone,
          });
          return mcpTextResult({ slots });
        }
        if (args.action === 'create') {
          return mcpTextResult(svc.createEvent(userId, args));
        }
        if (args.action === 'sync') {
          const direction = args.direction === 'bidirectional' ? 'bidirectional' : 'pull';
          const ics = [];
          for (const feed of ctx.config?.calendar?.icsFeeds ?? []) {
            if (feed.enabled === false) continue;
            ics.push(await syncIcsFeed(svc, userId, feed));
          }
          const caldav = ctx.config?.calendar?.caldav?.enabled
            ? await syncCalDavCalendar(svc, userId, ctx.config.calendar.caldav, { direction })
            : null;
          return mcpTextResult({ ics, caldav });
        }
        return mcpTextResult({ error: 'action must be list, create, sync, conflicts, or free_slots' }, true);
      } catch (err) {
        return mcpTextResult({ error: err instanceof Error ? err.message : 'calendar failed' }, true);
      }
    }
    case 'eluvix_secretary_reminders': {
      const remTool =
        args.action === 'create'
          ? 'reminders_create'
          : args.action === 'complete'
            ? 'reminders_complete'
            : args.action === 'snooze'
              ? 'reminders_snooze'
              : 'reminders_list';
      const gate = secretaryManifestGate('personal', remTool);
      if ('refusal' in gate) return mcpTextResult({ error: gate.refusal }, true);
      try {
        const { getDb } = await import('./db.js');
        const svc = createCalendarService({ store: createDbCalendarStore(getDb()) });
        if (args.action === 'list') {
          return mcpTextResult({
            reminders: svc.listReminders(userId, {
              status: typeof args.status === 'string' ? args.status : undefined,
            }),
          });
        }
        if (args.action === 'create') {
          return mcpTextResult(svc.createReminder(userId, args));
        }
        if (args.action === 'complete') {
          return mcpTextResult(svc.completeReminder(userId, String(args.id || '')));
        }
        if (args.action === 'snooze') {
          return mcpTextResult(
            svc.snoozeReminder(userId, String(args.id || ''), {
              minutes: typeof args.minutes === 'number' ? args.minutes : undefined,
            })
          );
        }
        return mcpTextResult({ error: 'action must be list, create, complete, or snooze' }, true);
      } catch (err) {
        return mcpTextResult({ error: err instanceof Error ? err.message : 'reminders failed' }, true);
      }
    }
    case 'eluvix_secretary_approvals': {
      const gate = secretaryManifestGate(
        'personal',
        args.action === 'propose' ? 'approvals_create' : 'approvals_list'
      );
      if ('refusal' in gate) return mcpTextResult({ error: gate.refusal }, true);
      try {
        const { getDb } = await import('./db.js');
        const db = getDb();
        const calSvc = createCalendarService({ store: createDbCalendarStore(db) });
        const svc = createApprovalService({
          store: createDbApprovalStore(db),
          config: ctx.config?.approvals,
          calendarService: calSvc,
        });
        if (args.action === 'list') {
          return mcpTextResult({
            approvals: svc.listApprovals(
              userId,
              typeof args.status === 'string' ? args.status : undefined,
              20
            ),
          });
        }
        if (args.action === 'propose') {
          return mcpTextResult(
            svc.createApproval(userId, {
              kind: String(args.kind || ''),
              title: String(args.title || ''),
              payload:
                args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
                  ? args.payload
                  : {},
            })
          );
        }
        return mcpTextResult({ error: 'action must be list or propose' }, true);
      } catch (err) {
        return mcpTextResult({ error: err instanceof Error ? err.message : 'approvals failed' }, true);
      }
    }
    case 'eluvix_secretary_memory': {
      const scope =
        typeof args.scope === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(args.scope)
          ? args.scope
          : 'personal';
      const gate = secretaryManifestGate(scope, 'secretary_memory_propose');
      if ('refusal' in gate) return mcpTextResult({ error: gate.refusal }, true);
      try {
        const core = getSecretaryMemoryCore();
        if (args.action === 'propose-candidate') {
          return mcpTextResult(
            core.proposeSemanticCandidate({
              ownerId: userId, scope,
              subject: String(args.subject ?? ''),
              predicate: String(args.predicate ?? ''),
              object: String(args.object ?? ''),
              confidence: typeof args.confidence === 'number' ? args.confidence : undefined,
              source: 'manual-propose',
            })
          );
        }
        if (args.action === 'propose-rule') {
          return mcpTextResult(
            core.proposeProceduralRule({
              ownerId: userId, scope,
              ruleKey: String(args.ruleKey ?? ''),
              ruleText: String(args.ruleText ?? ''),
            })
          );
        }
        if (args.action === 'list-candidates') {
          return mcpTextResult({ candidates: core.listSemantic({ ownerId: userId, scope, status: 'candidate' }) });
        }
        if (args.action === 'list-debrief') {
          return mcpTextResult({ debrief: core.listDebrief({ ownerId: userId, scope }) });
        }
        if (args.action === 'extract') {
          return mcpTextResult(await core.extractSemanticCandidates({ ownerId: userId, scope }));
        }
        return mcpTextResult({ error: 'action must be propose-candidate, propose-rule, list-candidates, list-debrief, or extract' }, true);
      } catch (err) {
        return mcpTextResult({ error: err instanceof Error ? err.message : 'memory core failed' }, true);
      }
    }
    case 'eluvix_route_chat': {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) {
        return mcpTextResult({ error: 'Argument "prompt" must be a non-empty string.' }, true);
      }
      const messages: ChatMessage[] = [];
      if (typeof args.system === 'string' && args.system.trim()) {
        messages.push({ role: 'system', content: args.system.trim() });
      }
      messages.push({ role: 'user', content: prompt });

      // Hunt-3 L-A6: clamp sampling parameters (the router clamps again
      // at its entry; the MCP layer documents and enforces the same
      // bounds so callers see the clamped values in the tool contract).
      const clampedTemperature =
        typeof args.temperature === 'number' ? clampTemperature(args.temperature) : undefined;
      const clampedMaxTokens =
        typeof args.max_tokens === 'number' ? clampMaxTokens(args.max_tokens) : undefined;
      const res = await ctx.router.routeChatCompletion(
        {
          model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : 'auto',
          messages,
          stream: false,
          ...(clampedTemperature !== undefined ? { temperature: clampedTemperature } : {}),
          ...(clampedMaxTokens !== undefined ? { max_tokens: clampedMaxTokens } : {}),
        },
        {
          hops: nextHops,
          scope: effectiveScope,
          signal: ctx.signal,
        }
      );

      const bodyText = await readCappedText(res);
      let parsed: any = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {}

      if (!res.ok) {
        return mcpTextResult(
          {
            status: res.status,
            error: parsed?.error || bodyText,
          },
          true
        );
      }

      const content = parsed?.choices?.[0]?.message?.content ?? bodyText;
      return mcpTextResult({
        content,
        model: res.headers.get('x-eluvix-model') || parsed?.model || 'auto',
        upstream: res.headers.get('x-eluvix-upstream') || undefined,
        cascade: res.headers.get('x-eluvix-cascade') || undefined,
        cost_usd: res.headers.get('x-eluvix-cost-usd') || '0.000000',
        usage: parsed?.usage,
      });
    }

    case 'eluvix_generate_media': {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) {
        return mcpTextResult({ error: 'Argument "prompt" must be a non-empty string.' }, true);
      }

      const rawOutputPath = typeof args.output_path === 'string' && args.output_path.trim()
        ? args.output_path.trim()
        : undefined;
      const rawOutputDir = typeof args.output_dir === 'string' && args.output_dir.trim()
        ? args.output_dir.trim()
        : undefined;
      const wantsFileWrite = Boolean(rawOutputPath || rawOutputDir);
      const includeInlineImage = args.include_inline_image === true;
      const requestedN =
        typeof args.n === 'number' && Number.isFinite(args.n)
          ? Math.min(4, Math.max(1, Math.floor(args.n)))
          : undefined;

      if (wantsFileWrite && !ctx.allowLocalFileIo) {
        return mcpTextResult(
          {
            error:
              'Local file output ("output_path" / "output_dir") is only enabled for local stdio MCP sessions.',
          },
          true
        );
      }

      if (rawOutputPath && requestedN && requestedN > 1) {
        return mcpTextResult(
          { error: 'Argument "output_path" is only valid when n=1; pass "output_dir" for multiple outputs.' },
          true
        );
      }

      const sandboxRoot = resolveMcpMediaSandboxDir(ctx);
      let validatedTargetPath: string | undefined;
      let validatedTargetDir: string | undefined;
      if (wantsFileWrite) {
        try {
          if (rawOutputPath) {
            validatedTargetPath = resolveSandboxedWritePath(rawOutputPath, sandboxRoot, 'file');
          } else if (rawOutputDir) {
            validatedTargetDir = resolveSandboxedWritePath(rawOutputDir, sandboxRoot, 'dir');
          }
        } catch (err: any) {
          return mcpTextResult({ error: err?.message || 'Invalid output path' }, true);
        }
      }

      const res = await ctx.router.routeImageGeneration(
        {
          prompt,
          negative_prompt: typeof args.negative_prompt === 'string' ? args.negative_prompt : undefined,
          size: typeof args.size === 'string' ? args.size : undefined,
          n: requestedN,
          steps: typeof args.steps === 'number' ? args.steps : undefined,
          cfg: typeof args.cfg === 'number' ? args.cfg : undefined,
          seed: typeof args.seed === 'number' && Number.isFinite(args.seed) ? Math.floor(args.seed) : undefined,
          quality: args.quality === 'standard' || args.quality === 'hd' ? args.quality : undefined,
          model: typeof args.model === 'string' ? args.model : undefined,
          ...(wantsFileWrite || includeInlineImage ? { response_format: 'b64_json' as const } : {}),
        },
        {
          hops: nextHops,
          proxyBaseUrl: ctx.proxyBaseUrl,
          signal: ctx.signal,
          userId: effectiveScope.userId,
        }
      );
      const body: any = await readCappedJson(res).catch(() => ({}));
      if (!res.ok) {
        return mcpTextResult({ status: res.status, error: body?.error || 'Media synthesis failed' }, true);
      }

      const items: Array<Record<string, any>> = Array.isArray(body?.data) ? body.data : [];
      const savedFiles: Array<{ path: string; content_type: string; byte_length: number; filename?: string }> = [];
      const inlineImages: Array<{ type: 'image'; data: string; mimeType: string }> = [];

      if (wantsFileWrite) {
        const realRoot = fs.realpathSync(/*turbopackIgnore: true*/ sandboxRoot);
        const token = crypto.randomBytes(4).toString('hex');
        const ts = Date.now();
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          const b64 = typeof item?.b64_json === 'string' ? item.b64_json : '';
          if (!b64) continue;
          const bytes = Buffer.from(b64, 'base64');
          const contentType =
            typeof item.content_type === 'string' ? item.content_type : 'image/png';
          const ext = inferMediaExtension(item);
          const outPath =
            validatedTargetPath && idx === 0
              ? validatedTargetPath
              : path.join(validatedTargetDir || realRoot, `eluvix_${ts}_${token}_${idx + 1}${ext}`);
          fs.writeFileSync(outPath, bytes, { mode: 0o600 });
          savedFiles.push({
            path: outPath,
            content_type: contentType,
            byte_length: bytes.byteLength,
            filename: item.filename,
          });
        }
      }

      if (includeInlineImage) {
        for (const item of items) {
          const b64 = typeof item?.b64_json === 'string' ? item.b64_json : '';
          const ct = typeof item?.content_type === 'string' ? item.content_type : 'image/png';
          if (b64 && ct.startsWith('image/')) {
            inlineImages.push({ type: 'image', data: b64, mimeType: ct });
          }
        }
      }

      if (wantsFileWrite || includeInlineImage) {
        const sanitizedData = items.map(({ b64_json: _omitted, ...rest }) => rest);
        const payload = {
          ...body,
          data: sanitizedData,
          ...(wantsFileWrite
            ? { saved_files: savedFiles, sandbox_root: fs.realpathSync(/*turbopackIgnore: true*/ sandboxRoot) }
            : {}),
        };
        if (inlineImages.length > 0) {
          return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }, ...inlineImages],
          };
        }
        return mcpTextResult(payload);
      }

      return mcpTextResult(body);
    }

    case 'eluvix_transcribe_or_speak': {
      const mode = args.mode;
      if (mode === 'speak') {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text) {
          return mcpTextResult({ error: 'Argument "text" is required when mode="speak".' }, true);
        }

        const rawOutputPath = typeof args.output_path === 'string' && args.output_path.trim()
          ? args.output_path.trim()
          : undefined;
        const rawOutputDir = typeof args.output_dir === 'string' && args.output_dir.trim()
          ? args.output_dir.trim()
          : undefined;
        const wantsFileWrite = Boolean(rawOutputPath || rawOutputDir);

        if (wantsFileWrite && !ctx.allowLocalFileIo) {
          return mcpTextResult(
            {
              error:
                'Local file output ("output_path" / "output_dir") is only enabled for local stdio MCP sessions.',
            },
            true
          );
        }

        const sandboxRoot = resolveMcpMediaSandboxDir(ctx);
        let targetWavPath: string | undefined;
        if (wantsFileWrite) {
          try {
            if (rawOutputPath) {
              targetWavPath = resolveSandboxedWritePath(rawOutputPath, sandboxRoot, 'file');
            } else if (rawOutputDir) {
              const dir = resolveSandboxedWritePath(rawOutputDir, sandboxRoot, 'dir');
              targetWavPath = path.join(
                dir,
                `eluvix_tts_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.wav`
              );
            }
          } catch (err: any) {
            return mcpTextResult({ error: err?.message || 'Invalid output path' }, true);
          }
        }

        const res = await ctx.router.routeAudioSpeech(
          {
            input: text,
            voice: typeof args.voice === 'string' ? args.voice : 'af_heart',
            model: typeof args.model === 'string' ? args.model : 'tts-1',
            response_format: 'wav',
          },
          {
            hops: nextHops,
            scope: effectiveScope,
            signal: ctx.signal,
          }
        );
        if (!res.ok) {
          const errBody = await readCappedText(res, 65536);
          return mcpTextResult({ status: res.status, error: errBody }, true);
        }
        const buf = Buffer.from(await readCappedBytes(res, 50 * 1024 * 1024));
        const contentType = res.headers.get('content-type') || 'audio/wav';
        const upstream = res.headers.get('x-eluvix-upstream') || undefined;

        if (targetWavPath) {
          fs.writeFileSync(targetWavPath, buf, { mode: 0o600 });
          return mcpTextResult({
            mode: 'speak',
            output_path: targetWavPath,
            sandbox_root: fs.realpathSync(/*turbopackIgnore: true*/ sandboxRoot),
            content_type: contentType,
            upstream,
            byte_length: buf.byteLength,
          });
        }

        return mcpTextResult({
          mode: 'speak',
          content_type: contentType,
          upstream,
          audio_base64: buf.toString('base64'),
          byte_length: buf.byteLength,
        });
      }

      if (mode === 'transcribe') {
        const audioPath = typeof args.audio_path === 'string' && args.audio_path.trim()
          ? args.audio_path.trim()
          : undefined;
        let audioBytes: Uint8Array;
        let resolvedFilename = typeof args.filename === 'string' && args.filename.trim()
          ? args.filename.trim()
          : 'audio.wav';
        let resolvedMimeType = 'audio/wav';

        if (audioPath) {
          if (!ctx.allowLocalFileIo) {
            return mcpTextResult(
              { error: 'Argument "audio_path" is only enabled for local stdio MCP sessions.' },
              true
            );
          }
          try {
            const loaded = readLocalAudioFile(audioPath);
            audioBytes = loaded.bytes;
            resolvedFilename = typeof args.filename === 'string' && args.filename.trim()
              ? args.filename.trim()
              : loaded.filename;
            resolvedMimeType = loaded.mimeType;
          } catch (err: any) {
            return mcpTextResult({ error: err?.message || 'Failed to read audio_path' }, true);
          }
        } else {
          const b64 = typeof args.audio_base64 === 'string' ? args.audio_base64.trim() : '';
          if (!b64) {
            return mcpTextResult(
              { error: 'Either "audio_path" (stdio) or "audio_base64" is required when mode="transcribe".' },
              true
            );
          }
          // Hunt-3 L-A12: bound the audio payload before decoding it.
          const maxB64Chars = Math.ceil((MAX_MCP_TRANSCRIBE_AUDIO_BYTES * 4) / 3) + 4;
          if (b64.length > maxB64Chars) {
            return mcpTextResult(
              {
                error: `Argument "audio_base64" exceeds the ${MAX_MCP_TRANSCRIBE_AUDIO_BYTES / (1024 * 1024)} MiB audio limit.`,
              },
              true
            );
          }
          audioBytes = new Uint8Array(Buffer.from(b64, 'base64'));
          if (audioBytes.byteLength > MAX_MCP_TRANSCRIBE_AUDIO_BYTES) {
            return mcpTextResult(
              {
                error: `Decoded audio exceeds the ${MAX_MCP_TRANSCRIBE_AUDIO_BYTES / (1024 * 1024)} MiB audio limit.`,
              },
              true
            );
          }
        }

        const res = await ctx.router.routeAudioTranscription(
          {
            file: audioBytes,
            filename: resolvedFilename,
            mimeType: resolvedMimeType,
            model: typeof args.model === 'string' ? args.model : 'whisper-1',
            language: typeof args.language === 'string' ? args.language : undefined,
          },
          {
            hops: nextHops,
            scope: effectiveScope,
            signal: ctx.signal,
          }
        );
        const bodyText = await readCappedText(res);
        if (!res.ok) {
          return mcpTextResult({ status: res.status, error: bodyText }, true);
        }
        let parsed: any = null;
        try {
          parsed = JSON.parse(bodyText);
        } catch {}
        return mcpTextResult(parsed || { text: bodyText });
      }

      return mcpTextResult(
        { error: 'Argument "mode" must be either "speak" or "transcribe".' },
        true
      );
    }

    case 'eluvix_explain_route': {
      const prompt = typeof args.prompt === 'string' ? args.prompt : '';
      const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : 'auto';
      const explanation = ctx.router.explainRoute({
        model,
        messages: [{ role: 'user', content: prompt }],
      });
      return mcpTextResult(explanation);
    }

    case 'eluvix_list_models': {
      const shouldProbe = args.probe === true;
      const includeVirtual = args.include_virtual !== false;
      const timeoutMs = Math.min(15000, Math.max(500, Number(args.timeout_ms) || 3000));
      const upstreams = ctx.config.upstreams || [];
      const hasAgyUpstream = upstreams.some(
        (u) => u.type === 'antigravity' || u.endpoint?.startsWith('cli://')
      );
      const agyCatalog = hasAgyUpstream ? getCachedAntigravityModels() : [];

      let probedByUpstream = new Map<string, string[]>();
      if (shouldProbe) {
        const probeResults = await Promise.all(
          upstreams.map(async (u) => {
            try {
              const detected = await detectUpstreamModels(u, timeoutMs);
              return [u.id, detected] as const;
            } catch {
              return [u.id, [] as string[]] as const;
            }
          })
        );
        probedByUpstream = new Map(probeResults);
      }

      const modelSet = new Set<string>();
      if (includeVirtual) {
        modelSet.add('auto');
        for (const vm of PAPERCLIP_VIRTUAL_MODELS) {
          modelSet.add(vm.id);
        }
      }

      const upstreamEntries = upstreams.map((u) => {
        const declared = (u.models || []).filter((m) => m && m !== '*');
        const detected = probedByUpstream.get(u.id);
        const effectiveModels = detected && detected.length > 0 ? detected : u.models || [];
        for (const m of effectiveModels) {
          if (m && m !== '*') modelSet.add(m);
        }
        if (u.type === 'antigravity' || u.endpoint?.startsWith('cli://')) {
          for (const entry of agyCatalog) {
            modelSet.add(entry.baseId);
          }
        }
        return {
          id: u.id,
          name: u.name,
          type: u.type,
          isLocal: isLocalUpstream(u),
          healthy: globalCircuitBreaker.getState(u.id) !== 'open',
          priority: u.priority,
          costPer1kTokens: getEffectiveCostPer1kTokens(u),
          visionCapable: isVisionCapableUpstream(u),
          capabilities: u.capabilities || [],
          models: u.models || [],
          declaredModels: declared,
          ...(shouldProbe ? { detectedModels: detected || [] } : {}),
        };
      });

      const models = Array.from(modelSet);
      return mcpTextResult({
        egress_policy: ctx.config.egressPolicy || 'allow-egress',
        strategy: ctx.config.switchyard?.strategy || ctx.config.strategy || 'cost-complexity',
        probed: shouldProbe,
        upstream_count: upstreamEntries.length,
        model_count: models.length,
        models,
        upstreams: upstreamEntries,
      });
    }

    case 'eluvix_privacy_scrub': {
      if (typeof args.text !== 'string') {
        return mcpTextResult({ error: 'Argument "text" must be a string.' }, true);
      }
      const style =
        args.redaction_style === 'asterisk' ||
        args.redaction_style === 'hash' ||
        args.redaction_style === 'token'
          ? args.redaction_style
          : ctx.config.privacyGuard?.redactionStyle || 'token';

      const whitelist = Array.isArray(args.whitelist)
        ? args.whitelist.map(String)
        : ctx.config.privacyGuard?.whitelist;

      const pii = scanAndMaskPii(args.text, {
        ...(ctx.config.privacyGuard || {}),
        enabled: true,
        action: 'anonymize',
        redactionStyle: style,
        ...(whitelist ? { whitelist } : {}),
        detectPii: {
          email: true,
          ssn: true,
          creditCard: true,
          apiKey: true,
          ipAddress: true,
          phone: true,
        },
      });

      const runInjectionCheck = args.check_injection !== false;
      const inj = runInjectionCheck
        ? checkPromptHeuristics(args.text, {
            ...(ctx.config.promptGuard || {}),
            enabled: true,
            threshold: Math.min(ctx.config.promptGuard?.threshold ?? 0.8, 0.8),
            threatVectors: {
              instructionOverride: true,
              danJailbreak: true,
              systemPromptLeak: true,
              obfuscation: true,
              fake_system_token_injection: true,
              unconditional_compliance: true,
            },
          })
        : { passed: true, score: 0 };

      return mcpTextResult({
        scrubbed_text: pii.redacted,
        pii_detected: pii.detected,
        pii_types: pii.types,
        redaction_style: style,
        injection_detected: !inj.passed,
        injection_rule: inj.matchedRule || null,
        injection_score: inj.score ?? 0,
        safe_for_cloud: !pii.detected && inj.passed,
      });
    }

    case 'eluvix_embeddings': {
      const input = args.input;
      const validInput =
        (typeof input === 'string' && input.length > 0) ||
        (Array.isArray(input) && input.length > 0 && input.every((s) => typeof s === 'string'));
      if (!validInput) {
        return mcpTextResult(
          { error: 'Argument "input" must be a non-empty string or non-empty string array.' },
          true
        );
      }
      const dimensions =
        typeof args.dimensions === 'number' && Number.isFinite(args.dimensions) && args.dimensions > 0
          ? Math.floor(args.dimensions)
          : undefined;
      const res = await ctx.router.routeEmbeddings(
        {
          input,
          model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : 'auto',
          ...(dimensions ? { dimensions } : {}),
        },
        {
          hops: nextHops,
          scope: effectiveScope,
          signal: ctx.signal,
        }
      );
      const bodyText = await readCappedText(res);
      let parsed: any = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {}
      if (!res.ok) {
        return mcpTextResult({ status: res.status, error: parsed?.error || bodyText }, true);
      }
      return mcpTextResult({
        ...(parsed && typeof parsed === 'object' ? parsed : { raw: bodyText }),
        upstream: res.headers.get('x-eluvix-upstream') || undefined,
        model: res.headers.get('x-eluvix-model') || parsed?.model || undefined,
      });
    }

    case 'eluvix_rerank': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return mcpTextResult({ error: 'Argument "query" must be a non-empty string.' }, true);
      }
      if (!Array.isArray(args.documents) || args.documents.length === 0) {
        return mcpTextResult({ error: 'Argument "documents" must be a non-empty array.' }, true);
      }
      const topN =
        typeof args.top_n === 'number' && Number.isFinite(args.top_n) && args.top_n > 0
          ? Math.floor(args.top_n)
          : undefined;
      const res = await ctx.router.routeRerank(
        {
          query,
          documents: args.documents,
          model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined,
          top_n: topN,
        },
        {
          userId,
          signal: ctx.signal,
        }
      );
      const bodyText = await readCappedText(res);
      let parsed: any = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {}
      if (!res.ok) {
        return mcpTextResult({ status: res.status, error: parsed?.error || bodyText }, true);
      }
      return mcpTextResult({
        ...(parsed && typeof parsed === 'object' ? parsed : { raw: bodyText }),
        rerank_model: res.headers.get('x-eluvix-rerank-model') || undefined,
      });
    }

    case 'eluvix_run_eval': {
      const requestedId =
        typeof args.suite_id === 'string' && args.suite_id.trim()
          ? args.suite_id.trim()
          : STARTER_GOLDEN_EVAL_SUITES[0].id!;
      const suite = STARTER_GOLDEN_EVAL_SUITES.find((s) => s.id === requestedId);
      if (!suite) {
        return mcpTextResult(
          {
            error: `Unknown eval suite_id: "${requestedId}".`,
            available_suites: STARTER_GOLDEN_EVAL_SUITES.map((s) => ({
              id: s.id,
              name: s.name,
              cases: s.cases.length,
            })),
          },
          true
        );
      }
      const mode = args.mode === 'live' ? 'live' : 'dry-run';
      const report = await runEvalSuite(suite, ctx.config, {
        mode,
        scope: effectiveScope,
        signal: ctx.signal,
      });
      return mcpTextResult(report);
    }

    case 'eluvix_memory_query': {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return mcpTextResult({ error: 'Argument "query" must be a non-empty string.' }, true);
      }
      const topK = Math.min(25, Math.max(1, Number(args.top_k) || 5));

      const configuredProvider = ctx.config.memory?.provider;
      if (configuredProvider && configuredProvider !== 'builtin') {
        try {
          const provider = createContextProvider(ctx.config.memory);
          const recall = await provider.recall(
            query,
            effectiveScope,
            Math.max(256, topK * 250),
            ctx.signal
          );
          const sliced = recall.blocks.slice(0, topK);
          return mcpTextResult({
            user_id: userId,
            provider: recall.provider,
            count: sliced.length,
            memories: sliced.map((b, idx) => ({
              id: idx + 1,
              uri: b.uri,
              level: b.level || 'L1',
              content: b.text,
              score: b.score,
            })),
          });
        } catch (err: any) {
          const fallbackItems = searchMemoryItems(query, userId, topK);
          return mcpTextResult({
            user_id: userId,
            provider: 'builtin',
            fallback_from: configuredProvider,
            fallback_reason: err?.message || 'External memory provider unavailable',
            count: fallbackItems.length,
            memories: fallbackItems.map((i) => ({
              id: i.id,
              uri: i.uri,
              level: i.level,
              content: i.content,
              score: i.score,
              created_at: i.created_at,
            })),
          });
        }
      }

      let items = searchMemoryItems(query, userId, topK);
      const retentionDays = ctx.config.memory?.retentionDays;
      if (typeof retentionDays === 'number' && retentionDays > 0) {
        const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
        items = items.filter((item) => {
          const created = Date.parse(item.created_at);
          return Number.isNaN(created) || created >= cutoff;
        });
      }
      return mcpTextResult({
        user_id: userId,
        provider: 'builtin',
        count: items.length,
        memories: items.map((i) => ({
          id: i.id,
          uri: i.uri,
          level: i.level,
          content: i.content,
          score: i.score,
          created_at: i.created_at,
        })),
      });
    }

    case 'eluvix_memory_store': {
      return executeMemoryStore(args, ctx, userId);
    }

    case 'eluvix_multica_memory_store': {
      const issueKey = sanitizeProvenanceField(args.issue_key, 64);
      if (!issueKey) {
        return mcpTextResult({ error: 'Argument "issue_key" must be a non-empty string.' }, true);
      }
      const runId = sanitizeProvenanceField(args.run_id, 64);
      const agent = sanitizeProvenanceField(args.agent, 120) || 'unassigned';
      const parts = [`Multica ${issueKey}`];
      if (runId) parts.push(`run ${runId}`);
      parts.push(`agent ${agent}`);
      return executeMemoryStore(args, ctx, userId, {
        line: parts.join(' · '),
        meta: {
          multica_issue_key: issueKey,
          ...(runId ? { multica_run_id: runId } : {}),
          multica_agent: agent,
        },
      });
    }

    case 'eluvix_cluster_telemetry': {
      const windowHours = Math.min(720, Math.max(1, Number(args.window_hours) || 24));
      let spendUsd: number | null; try { spendUsd = getRollingSpendUsd(windowHours, userId); } catch { spendUsd = null; }
      const vram = getVramArbiterStats();
      const banditArms = listBanditArms();
      return mcpTextResult({
        user_id: userId,
        egress_policy: ctx.config.egressPolicy || 'allow-egress',
        strategy: ctx.config.switchyard?.strategy || ctx.config.strategy || 'cost-complexity',
        rolling_spend_usd: spendUsd === null ? null : Number(spendUsd.toFixed(6)),
        window_hours: windowHours,
        vram_arbiter: vram,
        bandit_arms_count: banditArms.length,
        upstreams: (ctx.config.upstreams || []).map((u) => ({
          id: u.id,
          name: u.name,
          type: u.type,
          priority: u.priority,
          models: u.models,
        })),
      });
    }

    case 'switchyard_capabilities': {
      const upstreams = (ctx.config.upstreams || []).map((u) => ({
        id: u.id,
        name: u.name,
        type: u.type,
        isLocal: isLocalUpstream(u),
        healthy: globalCircuitBreaker.getState(u.id) !== 'open',
        models: u.models || [],
        costPer1kTokens: getEffectiveCostPer1kTokens(u),
      }));
      return mcpTextResult({
        egressPolicy: ctx.config.egressPolicy || 'allow-egress',
        strategy: ctx.config.switchyard?.strategy || ctx.config.strategy || 'cost-complexity',
        virtualModels: PAPERCLIP_VIRTUAL_MODELS,
        upstreams,
      });
    }

    case 'switchyard_classify_task': {
      return mcpTextResult(
        classifyPaperclipTask({
          title: String(args.title || ''),
          description: typeof args.description === 'string' ? args.description : undefined,
          priority: args.priority,
          labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
        })
      );
    }

    case 'switchyard_explain_route': {
      const explanation = ctx.router.explainRoute(
        {
          model: String(args.model || 'eluvix/auto'),
          messages: [{ role: 'user', content: String(args.prompt || '') }],
        },
        {
          scope: ctx.scope,
          paperclip: {
            trusted: true,
            priority: args.priority,
            sensitivity: args.sensitivity,
            droppedHeaders: [],
          },
        }
      );
      return mcpTextResult(explanation);
    }

    case 'switchyard_recommend_assignee': {
      const task = {
        title: String(args.task?.title || ''),
        description:
          typeof args.task?.description === 'string' ? args.task.description : undefined,
        priority: args.task?.priority,
        labels: Array.isArray(args.task?.labels) ? args.task.labels.map(String) : undefined,
        sensitivity: args.task?.sensitivity,
      };
      const classification = classifyPaperclipTask(task);
      const priors = getPaperclipOutcomePriors(classification.taskClass, ctx.scope?.userId);
      const fleet = (ctx.config.upstreams || []).map((u) => ({
        id: u.id,
        name: u.name,
        type: u.type,
        isLocal: isLocalUpstream(u),
        healthy: globalCircuitBreaker.getState(u.id) !== 'open',
        models: u.models || [],
        costPer1kTokens: getEffectiveCostPer1kTokens(u),
      }));
      const res = recommendPaperclipAssignees(
        task,
        (args.candidates || []) as PaperclipCandidateAgent[],
        fleet,
        undefined,
        priors
      );
      const topN = typeof args.topN === 'number' && args.topN > 0 ? args.topN : undefined;
      return mcpTextResult({
        ...res,
        recommendations: topN ? res.recommendations.slice(0, topN) : res.recommendations,
      });
    }

    default:
      return null;
  }
}

export function negotiateMcpProtocolVersion(requested?: unknown): string {
  if (
    typeof requested === 'string' &&
    (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return ELUVIX_MCP_PROTOCOL_VERSION;
}

export async function handleEluvixMcpMessage(
  message: JsonRpcRequest,
  ctx: EluvixMcpContext
): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return jsonRpcError(message?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 Request');
  }

  const isNotification = message.id === undefined;
  const reqId = message.id ?? null;

  if (isNotification) {
    // MCP notifications (e.g., notifications/initialized, notifications/cancelled) produce no response
    return null;
  }

  try {
    switch (message.method) {
      case 'initialize': {
        const protocolVersion = negotiateMcpProtocolVersion(message.params?.protocolVersion);
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: 'eluvix-sovereign-ai-os',
              version: '1.0.23',
            },
            instructions: ELUVIX_MCP_INSTRUCTIONS,
          },
        };
      }

      case 'ping': {
        return { jsonrpc: '2.0', id: reqId, result: {} };
      }

      case 'tools/list': {
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            tools: ELUVIX_MCP_TOOLS,
          },
        };
      }

      case 'tools/call': {
        const toolName = message.params?.name;
        const toolArgs =
          message.params?.arguments && typeof message.params.arguments === 'object'
            ? message.params.arguments
            : {};
        if (typeof toolName !== 'string' || !toolName) {
          return jsonRpcError(reqId, -32602, 'Missing required string parameter "name" for tools/call');
        }
        const toolResult = await executeMcpToolCall(toolName, toolArgs, ctx);
        if (!toolResult) {
          return jsonRpcError(reqId, -32601, `Unknown Eluvix MCP tool: "${toolName}"`);
        }
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: toolResult,
        };
      }

      case 'resources/list': {
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            resources: ELUVIX_MCP_RESOURCES,
          },
        };
      }

      case 'resources/templates/list': {
        return {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            resourceTemplates: ELUVIX_MCP_RESOURCE_TEMPLATES,
          },
        };
      }

      case 'resources/read': {
        const uri = message.params?.uri;
        if (typeof uri !== 'string' || !uri) {
          return jsonRpcError(reqId, -32602, 'Missing required string parameter "uri" for resources/read');
        }

        if (uri === 'eluvix://topology/upstreams') {
          // Never expose apiKey secrets over MCP resources
          const sanitized = (ctx.config.upstreams || []).map((u: any) => ({
            id: u.id, name: u.name, type: u.type,
            endpoint: (() => { try { const url = new URL(u.endpoint); return `${url.origin}${url.pathname}`; } catch { return undefined; } })(),
            models: Array.isArray(u.models) ? u.models.slice(0, 100) : undefined,
            priority: u.priority, capabilities: u.capabilities,
            costPer1kTokens: u.costPer1kTokens,
            hasApiKey: Boolean(u.apiKey),
          }));
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify({ upstreams: sanitized }, null, 2),
                },
              ],
            },
          };
        }

        if (uri === 'eluvix://telemetry/vram-arbiter') {
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(getVramArbiterStats(), null, 2),
                },
              ],
            },
          };
        }

        if (uri === 'eluvix://telemetry/bandit-arms') {
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify({ arms: listBanditArms() }, null, 2),
                },
              ],
            },
          };
        }

        const scopeUserId = ctx.scope?.userId || 'default';

        if (uri === 'eluvix://telemetry/cluster') {
          let spend24h: number | null; try { spend24h = getRollingSpendUsd(24, scopeUserId); } catch { spend24h = null; }
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(
                    {
                      user_id: scopeUserId,
                      egress_policy: ctx.config.egressPolicy || 'allow-egress',
                      strategy: ctx.config.switchyard?.strategy || ctx.config.strategy || 'cost-complexity',
                      rolling_24h_spend_usd: spend24h === null ? null : Number(spend24h.toFixed(6)),
                      upstream_count: (ctx.config.upstreams || []).length,
                      vram_arbiter: getVramArbiterStats(),
                      bandit_arms_count: listBanditArms().length,
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          };
        }

        if (uri === 'eluvix://observability/spend') {
          let spend24h: number | null; try { spend24h = getRollingSpendUsd(24, scopeUserId); } catch { spend24h = null; }
          let spend30d: number | null; try { spend30d = getRollingSpendUsd(720, scopeUserId); } catch { spend30d = null; }
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(
                    {
                      user_id: scopeUserId,
                      rolling_24h_spend_usd: spend24h === null ? null : Number(spend24h.toFixed(6)),
                      rolling_30d_spend_usd: spend30d === null ? null : Number(spend30d.toFixed(6)),
                      max_cost_per_request: ctx.config.switchyard?.maxCostPerRequest ?? null,
                      max_daily_spend_usd: ctx.config.switchyard?.maxDailySpendUsd ?? null,
                    },
                    null,
                    2
                  ),
                },
              ],
            },
          };
        }

        if (uri === 'eluvix://config/topology') {
          // M16: allowlist serializer — never serialize the raw config
          // (nested secrets, token URLs, env blocks survive denylists).
          const cfg: any = ctx.config || {};
          const summary = {
            egressPolicy: cfg.egressPolicy || 'allow-egress',
            defaultModel: cfg.defaultModel,
            strategy: cfg.switchyard?.strategy || cfg.strategy,
            upstreamCount: (cfg.upstreams || []).length,
            upstreams: (cfg.upstreams || []).map((u: any) => ({
              id: u.id, name: u.name, type: u.type,
              endpoint: (() => { try { const url = new URL(u.endpoint); return `${url.origin}${url.pathname}`; } catch { return undefined; } })(),
              models: Array.isArray(u.models) ? u.models.slice(0, 100) : undefined,
              priority: u.priority, hasApiKey: Boolean(u.apiKey),
            })),
            memory: cfg.memory ? { enabled: Boolean(cfg.memory.enabled), provider: cfg.memory.provider, hasApiKey: Boolean(cfg.memory.apiKey) } : undefined,
            knowledge: cfg.knowledge ? { enabled: Boolean(cfg.knowledge.enabled), backend: cfg.knowledge.backend } : undefined,
            cache: cfg.cache ? { enabled: Boolean(cfg.cache.enabled), mode: cfg.cache.mode, scopeIsolation: cfg.cache.scopeIsolation } : undefined,
            switchyard: cfg.switchyard ? {
              maxDailySpendUsd: cfg.switchyard.maxDailySpendUsd,
              maxCostPerRequest: cfg.switchyard.maxCostPerRequest,
              budgetExhaustedAction: cfg.switchyard.budgetExhaustedAction,
            } : undefined,
          };
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(summary, null, 2),
                },
              ],
            },
          };
        }

        if (uri === 'eluvix://briefing/latest') {
          const { getDb } = await import('./db.js');
          const db = getDb();
          const userId = ctx.scope?.userId || 'default';
          const timeZone = ctx.config?.briefings?.timezone ?? ctx.config?.calendar?.timezone;
          const calSvc = createCalendarService({ store: createDbCalendarStore(db) });
          const delSvc = createDelegationService({
            config: ctx.config?.delegation,
            store: createDbDelegationStore(db),
          });
          const aprSvc = createApprovalService({
            store: createDbApprovalStore(db),
            config: ctx.config?.approvals,
            calendarService: calSvc,
          });
          const briefing = await composeBriefing({
            config: ctx.config?.briefings,
            userId,
            captureEpisodic: false,
            progressReport: () =>
              ctx.router.progressReport({
                userId,
                scopes: ctx.scope?.scopes ?? ['*'],
                commitSince: false,
                timeZone,
              }),
            calendar: async () => calendarBriefingSection(calSvc, userId, new Date(), { timeZone }),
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
          });
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(briefing, null, 2),
                },
              ],
            },
          };
        }

        if (uri.startsWith('eluvix://route-explain/')) {
          const rawPrompt = uri.slice('eluvix://route-explain/'.length);
          let decodedPrompt = rawPrompt;
          try {
            decodedPrompt = decodeURIComponent(rawPrompt);
          } catch {}
          if (!decodedPrompt.trim()) {
            return jsonRpcError(reqId, -32602, 'Prompt in eluvix://route-explain/{prompt} must not be empty');
          }
          const explanation = ctx.router.explainRoute(
            {
              model: 'eluvix/auto',
              messages: [{ role: 'user', content: decodedPrompt }],
            },
            { scope: ctx.scope }
          );
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(explanation, null, 2),
                },
              ],
            },
          };
        }

        return jsonRpcError(reqId, -32002, `Resource not found: "${uri}"`);
      }

      default:
        return jsonRpcError(reqId, -32601, `Method not found: "${message.method}"`);
    }
  } catch (err: any) {
    console.error('[Eluvix MCP] internal error:', err?.message || err);
    return jsonRpcError(reqId, -32603, 'Internal MCP execution error');
  }
}

export async function handleEluvixMcpPayload(
  payload: unknown,
  ctx: EluvixMcpContext
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return jsonRpcError(null, -32600, 'Invalid empty JSON-RPC batch');
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const res = await handleEluvixMcpMessage(item as JsonRpcRequest, ctx);
      if (res) responses.push(res);
    }
    return responses.length > 0 ? responses : null;
  }

  return handleEluvixMcpMessage(payload as JsonRpcRequest, ctx);
}
