export interface DocSection {
  id: string;
  title: string;
  category: string;
  icon: string;
  badge?: string;
  summary: string;
  content: {
    overview: string;
    subsections: {
      title: string;
      body: string;
      code?: {
        language: string;
        content: string;
      };
      table?: {
        headers: string[];
        rows: string[][];
      };
      note?: string;
    }[];
  };
}

export const DOC_CATEGORIES = [
  'Getting Started',
  'Core Architecture',
  'Agent Ecosystem',
  'Security & Privacy',
  'Integration & API',
  'Hardware & Platform',
] as const;

export const DOC_SECTIONS: DocSection[] = [
  {
    id: 'getting-started',
    title: 'Installation & Setup',
    category: 'Getting Started',
    icon: '🚀',
    summary: 'Install dependencies, configure zero-config auth, manage local TLS certificates, and boot the server with same-port HTTP to HTTPS auto-upgrade on port 3588.',
    content: {
      overview: 'Eluvix is a sovereign tokenomics mitigation and multimodal LLM routing gateway and node studio. It runs on bare metal or inside Docker, shifting routine token burn to local hardware (NVIDIA CUDA or AMD ROCm) while bridging frontier cloud models into a single OpenAI-compatible endpoint.',
      subsections: [
        {
          title: 'Prerequisites',
          body: 'Ensure your environment meets the minimum runtime specifications:',
          table: {
            headers: ['Component', 'Requirement', 'Purpose'],
            rows: [
              ['Node.js', 'v22.13.0+ LTS', 'Required for built-in node:sqlite and ESM modules'],
              ['pnpm', 'v11.0.0+', 'Package manager for workspace monorepo'],
              ['mkcert', 'Recommended', 'Automated issuance of trusted local TLS certificates'],
              ['Docker & Compose', 'v2.20+ (Optional)', 'Containerized local engines (vLLM, Ollama, OpenViking, TrueForge)'],
              ['GPU Drivers', 'NVIDIA CUDA or AMD ROCm', 'Hardware acceleration (optional, CPU fallback supported)'],
            ],
          },
        },
        {
          title: 'Quickstart Commands',
          body: 'Clone the repository and launch the local development gateway:',
          code: {
            language: 'bash',
            content: `# 1. Clone repository
git clone https://github.com/Eluvixrouter/eluvix.git
cd eluvix

# 2. Install monorepo dependencies
pnpm install

# 3. Launch Eluvix gateway (compiles @eluvixos/router-core & starts server)
pnpm dev`,
          },
        },
        {
          title: 'Dual-Protocol Same-Port TLS Auto-Upgrade (Port 3588)',
          body: 'Eluvix features an in-kernel TCP byte-sniffing demuxer on port 3588. When clients connect over HTTPS, standard encrypted TLS terminates. When a plaintext HTTP client connects to http://127.0.0.1:3588, the server immediately sniffs the first byte and returns an HTTP/1.1 308 Permanent Redirect to https://127.0.0.1:3588 on the exact same port, eliminating protocol mismatch errors.',
          note: 'An optional secondary redirect listener is also bound to port 3580 for legacy curl scripts and automated health-checkers.',
        },
        {
          title: 'Automatic Credential Generation',
          body: 'Eluvix is zero-config by default. On initial boot, it creates ~/.config/eluvix/auth.json with permissions 0o600 containing an auto-generated admin password and NextAuth session secret. The password is printed directly in the terminal console on startup.',
        },
      ],
    },
  },
  {
    id: 'architecture',
    title: 'Architecture & Pipeline',
    category: 'Core Architecture',
    icon: '🏗️',
    summary: 'Explore the 9-stage execution pipeline from Named Key authentication to memory recall, loop guards, switchyard routing, and egress sanitization.',
    content: {
      overview: 'Eluvix operates as an in-flight proxy and execution pipeline. Every incoming prompt passes through a series of deterministic security, context, routing, and egress stages.',
      subsections: [
        {
          title: 'The 9 Pipeline Stages',
          body: 'The @eluvixos/router-core pipeline executes incoming chat completion requests in strict sequence:',
          table: {
            headers: ['Stage', 'Component', 'Function'],
            rows: [
              ['1. Named Key Auth', 'Key Authenticator', 'Validates Bearer token, maps to userId, assigns origin (client vs harness)'],
              ['2. Memory Recall', 'Context Engine', 'Queries OpenViking/Mem0/Claude-Mem/SQLite and injects <recalled_context> block'],
              ['3. Loop Guard', 'Recursion Firewall', 'Inspects x-eluvix-hops; rejects with 429 if hops >= threshold (default 2)'],
              ['4. Response Cache', 'Semantic Cache', 'Checks in-memory cache for exact or high-similarity query hits (user-scoped)'],
              ['5. Privacy Guard', 'PII Sanitizer', 'Redacts credentials, SSNs, credit cards, emails using token/asterisk/hash'],
              ['6. Semantic Guard', 'Prompt Firewall', 'Classifies jailbreaks, instruction overrides, and system prompt leaks'],
              ['7. Switchyard Router', 'Adaptive Balancer', 'Evaluates token complexity, cost ceilings, and latency SLAs to pick target'],
              ['8. Upstream Dispatch', 'Bifrost Gateway', 'Dispatches request to local engine, cloud provider, or agent harness'],
              ['9. Memory Egress & Commit', 'Egress Guard', 'Applies cloudMode filter/strip; auto-commits session facts to memory DB'],
            ],
          },
        },
        {
          title: 'Workspace Packages',
          body: 'The Eluvix monorepo is structured into 4 cohesive packages:',
          table: {
            headers: ['Package', 'Path', 'Role'],
            rows: [
              ['@eluvixos/router-core', 'packages/router-core', 'Headless TypeScript router library, memory engine, harness manager, and guards'],
              ['nextjs', 'apps/nextjs', 'Next.js 14 web console, Visual Editor, Playground, Observability, and /docs'],
              ['githubio', 'apps/githubio', 'Static MDX documentation website export for GitHub Pages'],
              ['desktop', 'apps/desktop', 'Electron desktop shell with native system tray daemon'],
            ],
          },
        },
      ],
    },
  },
  {
    id: 'editor',
    title: 'Eluvix Visual Node Routing Editor',
    category: 'Core Architecture',
    icon: '🔀',
    badge: 'PRO STUDIO',
    summary: 'Design, auto-layout, live-simulate, auto-heal, and compile graph execution topologies with 28+ specialized nodes using an ergonomic React Flow Pro Studio.',
    content: {
      overview: 'The Eluvix Visual Node Routing Editor (at /editor) provides an interactive Pro Studio canvas where operators visually wire local and cloud models, ComfyUI media synthesis DAGs, RamaLama OCI containers, security filters, tool servers, agent harnesses, and memory engines into a compiled RouterConfig.',
      subsections: [
        {
          title: 'Pro Studio Capabilities',
          body: 'The Eluvix Visual Node Routing Editor includes keyboard-driven orchestration, deterministic layout, live trace simulation, and automated graph healing:',
          table: {
            headers: ['Feature', 'Shortcut / Trigger', 'Capability'],
            rows: [
              ['Spotlight Command Palette', 'Cmd/Ctrl + K', 'Fuzzy-search 28+ node types, switch presets, trigger auto-layout, compile, or heal diagnostics without touching the mouse'],
              ['50-State Undo / Redo', 'Cmd/Ctrl + Z / Shift + Z', 'Full snapshot history across node additions, property edits, edge rewiring, and auto-layout transforms'],
              ['Sugiyama Auto-Layout', 'Toolbar / Palette', 'Deterministic 5-stage left-to-right topological layout (Entry/Guards -> Cache/Memory -> Routers -> Gateways -> Upstreams/Observability)'],
              ['Live Route Simulator', 'Simulate Panel', 'Runs non-destructive dry-run traces via /api/v1/route-explain (with optional Paperclip company, priority, budget, and sensitivity controls), highlighting selected edges in animated emerald and skipped paths in amber'],
              ['Live Edge Heat', 'Live Telemetry toggle', 'With live telemetry on, edges feeding recently busy upstreams glow like a wire getting hot — warm red to orange to amber to bright white by request volume in the poll window, cooling back to cold within about a minute of the last sighting; the wire one hop upstream of a hot segment glows one level cooler. Approximate: the 8s poll and last-100-logs window light an edge because its upstream was busy recently, not because a specific request just crossed it'],
              ['Golden Eval Gate', 'Evals Panel / eluvix-eval CLI', 'Runs $0.00 deterministic dry-run or live Golden Eval regression suites against unsaved canvas topologies with optional Verify Before Apply'],
              ['One-Click Diagnostic Auto-Fix', 'Fix Now / Fix All', 'Automatically heals disconnected nodes, ungrounded RAG pipelines, missing fallbacks, cloud PII leaks, and cycle loops'],
              ['4-Tier Deployment Orchestrator', 'Apply to Router / Deploy', 'Authoritatively updates ~/.config/eluvix/config.json (?authoritative=1) and deploys secret-redacted runtime bundles across Local Host, Standalone Docker (minimal topology), Docker Compose (core + topology + active stack mounted at /config), and k3d/Helm (checksum-annotated ConfigMap rollout). Deploy validates upstreams before mutating state, writes Bifrost upstream keys as ${ELUVIX_UPSTREAM_API_KEY_<NODE_ID>} environment references (bifrost.yaml written 0600) instead of raw values, and provisions OpenCode with a scoped configurator:opencode key (reused when still valid, otherwise freshly minted) instead of the master admin password'],
            ],
          },
        },
        {
          title: 'Supported Node Types',
          body: 'The editor includes specialized node categories across pre-routing, routing, local/cloud execution, media synthesis, and observability:',
          table: {
            headers: ['Node Type', 'Identifier', 'Key Parameters'],
            rows: [
              ['Router', 'switchyardNode', 'Strategy (including thompson-bandit), ETTC latency prediction (ettcRouting), Radix partial KV prefix affinity, modality-aware mediaIntentRouting, spillover ms, maxCostPerRequest, 24h maxDailySpendUsd'],
              ['Speculative Cascade', 'speculativeCascadeNode', 'Buffer-verify $0.00 local #draft -> #verifier escalation, confidenceThreshold, JSON/code validators, and async #shadow-student SFT/DPO distillation'],
              ['Task Router', 'taskRouterNode', 'Dynamic intent handles (#intent-code, #intent-reasoning, #intent-fast)'],
              ['RamaLama Container', 'ramalamaNode', 'Rootless OCI / Podman runtime (:8080), OCI/HF/Ollama URI, --rag OCI artifact, SELinux & airgap --network=none, Quadlet .container export'],
              ['llama.cpp Server', 'llamacppNode', 'Local GGUF llama-server (:8081), parallel slots (-np), Flash Attention (-fa on), quantized KV cache (q8_0/q4_0), speculative draft (-md)'],
              ['LiteRT-LM On-Device', 'litertNode', "Google LiteRT runtime via litert-lm serve (:9379), imported Gemma 4 / Qwen .litertlm checkpoints, /v1/models discovery, tier-1 local-fast at $0.00"],
              ['Remote Eluvix GPU Peer', 'eluvixPeerNode', 'Federate a CPU-only host (e.g. axonwall) to a second Eluvix instance (:3588 / :3001) on a LAN/Tailscale GPU machine hosting vLLM, Ollama, llama.cpp & ComfyUI; supports SHA-256 TLS cert pinning (probeTls), sovereign $0.00 local-only airgap eligibility, x-eluvix-peer-chain cycle prevention, and signed per-user federation assertions (x-eluvix-user-assertion, audit H5: HMAC-SHA256, 120s TTL, audience + replay checked, scopes intersected with the peer key; ELUVIX_FEDERATION_AUDIENCE / ELUVIX_FEDERATION_REQUIRE_ASSERTIONS=1 on the receiving side, eluvixPeer.assertionAudience on the sending side)'],
              ['ComfyUI Synthesis', 'comfyuiNode', 'Local diffusion & 3D mesh DAG engine (:8188), workflowPreset (flux-txt2img, sdxl-txt2img, wan21-txt2vid, hunyuan3d-mesh), VRAM policy, LLM prompt enhancer'],
              ['Sovereign Audio & Voice', 'audioVoiceNode', 'Headless Speech-to-Text (:8005 Speaches / Whisper.cpp) + Text-to-Speech (:8880 Kokoro / Piper) for /api/v1/audio/*'],
              ['Knowledge Base (RAG)', 'knowledgeBaseNode', 'Backend (lightrag, openviking-resources, qdrant, sqlite-fts), collectionUri, topK, retrievalMode'],
              ['Semantic Cache', 'semanticCacheNode', 'Backend (sqlite-fts, qdrant), similarityThreshold, ttlSeconds, hit/miss handles'],
              ['Upstream', 'modelGatewayNode / local / cloud', 'Endpoint URL, API key, model family (including Gemini 4 Carbon), context window, priority'],
              ['Privacy Guard', 'privacyGuardNode', 'Redaction style (token, asterisk, hash), entity filters, whitelist'],
              ['Semantic Guard', 'semanticGuardNode', 'Heuristic DeBERTa-v3/MiniLM vectors, optional neuralClassifier sidecar (Qwen3Guard-Gen-4B / Llama-Guard) with failClosed & checkOutput, sensitivity slider (0.50-0.99), action (block, strip, divert, warn)'],
              ['ZTAgent Zero-Trust Gate', 'ztAgentNode', 'Fail-closed local identity containment blocklist, destructive action signature scanning, 24h anomaly thresholds, optional OPA Rego policy evaluation, HMAC containment webhook, and optional ZTAgent Core sidecar (:8090)'],
              ['Secretary Persona 2.0', 'secretaryPersonaNode', 'Executive briefings (`?peek=1`, `?tz=`, `?format=audio`), automatic scope-gated in-chat tool loop, recurring/snoozed reminders, bidirectional CalDAV & .ics sync, idempotent scheduler, and tap-to-approve queue'],
              ['Agent Harness', 'harnessNode', 'Runtime (trueforge, openhands, mastra, letta, a2a, opencode, acp, hermes), approval policy'],
              ['Execution Sandbox', 'sandboxNode', 'Runtime (docker-exec, opensandbox, e2b), memoryLimitMb, networkPolicy, autoCleanup'],
              ['Consensus / Judge', 'consensusNode', 'Mode (judge, majority-vote, fastest-first), candidateCount, judgeModel, rubric'],
              ['Fallback Chain', 'fallbackChainNode', 'Circuit breaker failureThreshold, cooldownSeconds, hedgeDelayMs, primary/secondary/emergency handles'],
              ['Memory Engine', 'memoryNode', 'Provider (openviking, graphiti, lightrag, cognee, supermemory, mem0, claudemem, builtin), cloudMode'],
              ['Paperclip Bridge', 'paperclipBridgeNode', 'Paperclip Base URL + SSRF Probe, priority/budget/sensitivity rules, header trust, SecretRef hmacSecret status, requireSignedContext'],
              ['Tools & MCP', 'mcpToolNode / agentGatewayNode', 'Transport (stdio, SSE), access policy, secret discovery mappings'],
            ],
          },
        },
      ],
    },
  },
  {
    id: 'layouts',
    title: 'Topology Presets & Layouts',
    category: 'Core Architecture',
    icon: '🧩',
    summary: 'Load, export, and hot-swap visual routing topologies with file-backed JSON configurations in ~/.config/eluvix/layouts/.',
    content: {
      overview: 'Layouts encapsulate full node graphs, edge wirings, and viewport coordinates. They are stored as clean JSON documents and can be version-controlled, shared, or switched dynamically via the API.',
      subsections: [
        {
          title: 'Official Starter Presets',
          body: 'Eluvix includes pre-compiled starter layouts for common operational topologies:',
          table: {
            headers: ['Preset Name', 'Slug', 'Architecture Focus'],
            rows: [
              ['Single Local Engine', 'single-engine', 'Direct pipeline to local Ollama or vLLM instance with Privacy Guard'],
              ['Local/Cloud Gateway', 'gateway-cascade', 'Adaptive spillover from local GPU to cloud frontier when latency spikes'],
              ['Enterprise Multimodal', 'enterprise-multimodal', 'DeBERTa injection filter, PII hashing, vision routing, and Langfuse tracing'],
              ['OpenViking + TrueForge Mesh', 'openviking-trueforge-agentic', 'OpenViking L0/L1/L2 memory recall feeding Switchyard and TrueForge agent loop'],
              ['Resilient Consensus + RAG Mesh', 'resilient-consensus-rag-mesh', 'Semantic Cache, LightRAG Knowledge Base, Graphiti KG, Fallback Chain, Consensus Judge, and Sandbox'],
            ],
          },
        },
        {
          title: 'File-Backed Storage (~/.config/eluvix/layouts/)',
          body: 'Custom layouts saved in the Visual Editor are persisted as standalone JSON files. A background directory watcher detects manual file edits, enabling Git-based layout synchronization across server clusters. Layout import and save validate node types against the shared KNOWN_NODE_TYPES registry and validate node data — cliPath must be a bare or absolute agy path with no shell characters, endpoints must use an allowed scheme with no embedded credentials, and edges must reference existing nodes — enforced both in the editor import handler and in the server-side layout store.',
        },
      ],
    },
  },
  {
    id: 'switchyard',
    title: 'Switchyard Routing Engine',
    category: 'Core Architecture',
    icon: '⚡',
    summary: 'Modality-aware cost and complexity router that evaluates prompt difficulty, isolates media synthesis engines, manages fallback cascades, and enforces 24h rolling cloud spend caps.',
    content: {
      overview: 'Switchyard is the intelligent Layer-7 core of Eluvix. It classifies request modality (text, code, vision-input, image-gen, video-gen, mesh-3d), grades technical difficulty, and routes each prompt to the optimal local or cloud upstream while enforcing sovereign budget guardrails.',
      subsections: [
        {
          title: 'Complexity Tiers',
          body: 'Switchyard assigns one of four complexity grades based on token length, code syntax detection, and reasoning depth:',
          table: {
            headers: ['Tier', 'Heuristic Signature', 'Selected Engine Target'],
            rows: [
              ['simple', '< 150 tokens, conversational greeting, basic FAQ', 'Local fast model (e.g. llama3.2:1b, qwen2.5:0.5b)'],
              ['moderate', '150-800 tokens, summarization, general text', 'Local workhorse (e.g. llama3.1:8b, mistral:7b, RamaLama OCI)'],
              ['heavy', 'Complex code refactoring, AST transforms, logic', 'Specialized coding engine (e.g. qwen2.5-coder:32b, gemini-4-carbon-high)'],
              ['frontier', 'Multi-step proofs, 1M-token repo synthesis, ambiguous constraints', 'Frontier cloud or agent model (e.g. gemini-4-carbon-max, Claude 3.7 Sonnet)'],
            ],
          },
        },
        {
          title: 'Modality-Aware Media Intent Routing',
          body: 'When mediaIntentRouting is enabled (default true), Switchyard inspects every model: "auto" request before ranking upstreams. Standard text, coding, tool-calling, and vision-input chat completions automatically exclude synthesis-only ComfyUI nodes so text queries never hit a diffusion endpoint. Conversely, explicit generative synthesis prompts (image-gen, video-gen, mesh-3d) steer directly to matching ComfyUI workflow presets (flux-txt2img, wan21-txt2vid, hunyuan3d-mesh).',
        },
        {
          title: 'Rolling 24h Cloud Spend Guardrails',
          body: 'In addition to per-request caps (maxCostPerRequest), Switchyard tracks rolling 24-hour cloud spend in SQLite (getRollingSpendUsd(24)) and enforces maxDailySpendUsd according to budgetExhaustedAction:',
          table: {
            headers: ['Budget Action', 'Behavior When 24h Spend >= Cap', 'Response Headers'],
            rows: [
              ['prefer-local (Default)', 'Soft-fails over from paid cloud APIs to $0.00 local sovereign engines (Ollama, vLLM, RamaLama, Lemonade)', 'x-eluvix-budget-fallback: local-sovereign, x-eluvix-rolling-24h-spend-usd'],
              ['strict-local', 'Restricts candidate pool strictly to $0.00 local upstreams; returns HTTP 429 if no local engine is configured', 'x-eluvix-budget-guard: DENIED_DAILY_SPEND_CAP (when no local available)'],
              ['reject', 'Immediately halts completions with HTTP 429 budget_exceeded_error until the rolling 24h window cools down', 'x-eluvix-budget-guard: DENIED_DAILY_SPEND_CAP'],
            ],
          },
        },
        {
          title: 'Speculative Buffer-Verify Cascades & Online Thompson Bandit',
          body: 'Pair Switchyard with SpeculativeCascadeNode to verify $0.00 local #draft completions (JSON schema, balanced code fences, refusal detection, token logprob confidence) BEFORE flushing SSE bytes—escalating cleanly to #verifier with zero half-stream corruption. Enable strategy: "thompson-bandit" to adapt upstream selection online via SQLite-persisted Beta(alpha, beta) posteriors and Arena preference votes, while async #shadow-student mirroring captures PrivacyGuard-scrubbed SFT and DPO JSONL datasets.',
        },
        {
          title: 'Intra-Heartbeat Agent Trajectory Step Tiering',
          body: 'For multi-turn tool loops on eluvix/auto (or model: "auto" when switchyard.agentStepTiering is enabled), Switchyard inspects recent assistant/tool turns via classifyAgentTrajectoryStep and dynamically tiers steps into fast-local (short read/status follow-ups), code-specialist (edits/patches), or heavy-reasoning (stack traces or test failures), emitting X-Eluvix-Step-Tier while honoring Paperclip minTier/maxTier bounds.',
        },
        {
          title: 'Circuit Breaker & Fallback Cascades',
          body: 'If an upstream engine experiences a timeout (timeoutMs), connection drop, or latency spike exceeding spilloverThresholdMs, Switchyard instantly reroutes the request down a pre-configured fallback cascade without returning an error to the client.',
        },
      ],
    },
  },
  {
    id: 'harnesses',
    title: 'Agent Harnesses & Runtimes',
    category: 'Agent Ecosystem',
    icon: '🤖',
    badge: 'NEW',
    summary: 'Orchestrate stateful multi-turn agent loops with TrueForge, OpenHands, Mastra, Letta, A2A, opencode, ACP, Hermes, Multica, and CrewsAIdarr (cai), protected by the Loop Guard firewall.',
    content: {
      overview: 'Traditional LLM routers are purely reactive. Eluvix integrates 10 Agent Harnesses—runtimes that manage autonomous execution loops, tool calling, human-in-the-loop approvals, and sub-agent spawning.',
      subsections: [
        {
          title: 'Supported Agent Harnesses',
          body: 'Eluvix provides native protocol adapters for 10 self-hosted and federated agent runtimes:',
          table: {
            headers: ['Harness Kind', 'Default Port', 'Protocol & Primary Use Case'],
            rows: [
              ['trueforge', ':8790', 'Turn-based SSE runtime with human-in-the-loop tool approval policies'],
              ['openhands', ':3000', 'Autonomous SWE / CodeAct engineering agent with isolated workspace conversations'],
              ['mastra', ':4111', 'TypeScript-native workflow & agent server (/api/agents/{id}/generate)'],
              ['letta', ':8283', 'MemGPT stateful agent server with persistent self-editing core & archival memory'],
              ['a2a', ':8900', 'Linux Foundation / Google Agent2Agent JSON-RPC 2.0 federated peer delegation'],
              ['opencode', ':4096', 'Terminal-first autonomous coding server with session message streaming'],
              ['acp', 'stdio', 'Agent Client Protocol JSON-RPC 2.0 over stdio (e.g. Goose, Zed agents)'],
              ['hermes', ':8642', 'Lightweight OpenAI-compatible multi-step tool loop'],
              ['multica', ':8080', 'Dispatch work to Multica agents: create issue, assign agent, poll runs, steer — CLI-spawn, review-gated'],
              ['cai', 'stdio', 'CrewsAIdarr driven runs in a git repo: one task per spawn, real diff returned, shell denied by default'],
            ],
          },
        },
        {
          title: 'TrueForge Integration',
          body: 'TrueForge is an open-source tool-calling agent runtime. Eluvix communicates with TrueForge via REST sessions (POST /api/v1/sessions) and streams multi-step turn executions (POST /api/v1/sessions/{id}/turns) over Server-Sent Events (SSE).',
          code: {
            language: 'bash',
            content: `# Launch TrueForge or OpenHands container selectively via modular compose
docker compose up -d trueforge openhands

# TrueForge runs on port 8790:
# POST http://127.0.0.1:8790/api/v1/sessions
# POST http://127.0.0.1:8790/api/v1/sessions/{id}/turns`,
          },
        },
        {
          title: 'Headless Tool Approval Policies',
          body: 'When agents propose side-effecting operations (file modifications, bash execution, network requests), TrueForge suspends the turn until an approval event is dispatched (POST /turns/{id}/events). Eluvix supports 3 automated policies:',
          table: {
            headers: ['Policy', 'Behavior', 'Ideal Use Case'],
            rows: [
              ['auto-approve-readonly (Default)', 'Permits read-only tools (grep, cat, git status); pauses on write/exec', 'Standard developer desktop and semi-automated coding workflows'],
              ['auto-deny', 'Immediately denies any tool requiring elevated approval', 'Zero-trust unattended CI/CD pipelines'],
              ['surface', 'Forwards approval request over SSE to web console for human operator click', 'Interactive visual debugging in the Eluvix dashboard'],
            ],
          },
        },
        {
          title: 'Agent Client Protocol (ACP) & opencode',
          body: 'Eluvix supports opencode (autonomous coding agent server on port 4096) and the Agent Client Protocol (ACP), a standardized JSON-RPC 2.0 stdio protocol created by Zed and Anthropic for bidirectional editor-to-agent communication.',
        },
        {
          title: 'Multica Harness — Dispatch Work to Multica Agents (Eluvix → Multica)',
          body: 'Multica is a source-available team workspace where humans assign work to AI coding agents running on runtimes the operator controls. The Multica harness lets an Eluvix flow dispatch real coding work into a separately deployed Multica server (self-hosted, e.g. the VOW Helm install, or Multica Cloud) and read the run back: the adapter spawns the operator-installed `multica` CLI, creates an issue from the prompt, assigns the configured agent (assigning is what starts a run), polls `issue runs` until the run is terminal or the request deadline hits, then returns the run transcript as the chat completion. A run that is still working at the deadline is reported, never cancelled. Follow-up turns on a per-session harness steer the live run (`issue comment add --steer`) instead of opening a new issue. Auth is the calling user\'s own Multica PAT (`mul_…`) on the upstream apiKey (literal or SecretRef) — never a shared token, never a run-scoped `mat_…` token, which the adapter refuses. The server URL is validated with the SSRF guard (loopback/LAN carve-out) before it reaches the CLI, the CLI binary is resolved through the spawn gate (`MULTICA_CLI_BINARIES`), and the PAT is injected into the direct child\'s environment only. Dispatches are review-gated: issues are created with `--pr-auto-complete off`, so a human approves the result in Multica before anything merges. This integration is built on Multica (https://github.com/multica-ai/multica): Eluvix talks to a separately deployed Multica over its API/CLI and never bundles, vendors, or embeds it. Topology: the Multica server runs in-cluster (VOW Helm install) while the Multica daemon and Eluvix run on the same operator machine; runs execute on the daemon machine, not in the cluster. Transcript ingestion (opt-in, `harness.multica.ingestTranscripts: true`, default off): a background poller (default every 60s, `ingestPollIntervalMs`, clamped 10s–10min) re-reads terminal runs for Eluvix-dispatched issues and remembers their messages — one L1 record per agent message, with the issue key, run id, and agent carried as provenance, under the dispatching user only. Runs still working at the dispatch deadline are what ingestion closes: their transcripts otherwise never reach memory. Every message passes the T5 response-guard scan first (prompt-guard + PII scrub): an injection detection blocks the record entirely, PII is redacted and the redacted form stored. User-role messages (dispatch prompts, steering) are skipped — they are already in memory via the standard write-back. Dedup is a per-run high-water mark (`run-messages --since`) plus a content-hash backstop, so re-ingesting a run writes nothing new. Reverse direction (phase e): Multica-driven agents can also call back into Eluvix over MCP — Eluvix is registered as a workspace MCP server in the Multica library and bound to agents (`multica agent mcp add <agent-id> eluvix`); the agent gets `eluvix_route_chat`, `eluvix_memory_query`, and `eluvix_multica_memory_store` (T5-gated, provenance-stamped). See the Native Tools & Sovereign MCP Server section.',
          code: {
            language: 'json',
            content: `// Upstream entry (model: "harness/multica"). The apiKey is the
// calling user's own Multica PAT — a SecretRef is preferred.
{
  "id": "multica-1",
  "name": "Multica Dispatch",
  "type": "harness",
  "endpoint": "http://localhost:8080",
  "models": ["harness/multica"],
  "apiKey": "env:MULTICA_PAT",
  "harness": {
    "kind": "multica",
    "agentId": "Backend Agent",
    "approvals": "surface",
    "sessionMode": "per-eluvix-session",
    "multica": { "workspaceId": "ws-uuid", "project": "Core" }
  }
}

// Opt-in transcript ingestion (default off): a background poller pulls
// terminal runs for Eluvix-dispatched issues into memory. Every message
// is T5-scan-gated (injection blocked, PII redacted) and stored under
// the dispatching user only.
//   "multica": { "ingestTranscripts": true, "ingestPollIntervalMs": 60000 }

// CLI commands the adapter runs (operator-installed binary only):
//   multica --server-url <url> [--workspace-id <id>] issue create
//     --title "<first line>" --description-stdin --pr-auto-complete off
//   multica issue assign MUL-123 --to "Backend Agent"
//   multica issue runs MUL-123
//   multica issue run-messages <run-id> --issue MUL-123
//   multica issue comment add MUL-123 --content-stdin --steer <run-id>
//   multica issue cancel-task <run-id> --issue MUL-123
//   multica issue rerun-task <run-id> --issue MUL-123 [--fresh]`,
          },
        },
        {
          title: 'Google Antigravity SDK Harness — LiteRT / Local OpenAI / Gemini (antigravity-sdk)',
          body: 'Eluvix hosts the Google Antigravity SDK (Python google-antigravity, pinned to 0.1.24, Research Preview/Alpha) as the antigravity-sdk harness kind (model: harness/antigravity-sdk, endpoint antigravity-sdk://local) — separate from the antigravity upstream type, which spawns the agy CLI for cloud Gemini. Eluvix spawns its shipped runner (packages/router-core/assets/antigravity-sdk-runner.py) under your Python (harness.antigravitySdk.pythonPath, default python3, through the CLI spawn gate); you install the SDK, Eluvix never bundles it or any model. Modes (harness.antigravitySdk.mode, required): litert = LiteRTAgentConfig over an imported .litertlm checkpoint (modelPath absolute, ~/ expanded; backend gpu|npu only, no CPU; enableSpeculativeDecoding, cacheDir), local; openai = LocalOpenAIAgentConfig(model, baseUrl) against an unauthenticated local server (Ollama http://localhost:11434/v1, LM Studio http://localhost:1234/v1; baseUrl SSRF-validated), local when loopback/LAN; gemini = LocalAgentConfig cloud (model + upstream apiKey literal/SecretRef, delivered to the runner via the stdin job spec only — never argv, never env). Locality follows the mode: egressPolicy local-only admits litert/local-openai and refuses gemini. Streaming maps SDK chunks to SSE, usage_metadata to token accounting, and per-session harnesses persist conversation_id per (upstream, user, session) (x-eluvix-antigravity-sdk-conversation header). Policies are deny-by-default with read-only builtins allowed (view_file, list_directory, find_file, search_directory, finish; readonlyTools extends); interactive ask_user IPC is deferred, tool-bearing client requests and approval never are refused, workspaces only when configured. antigravitySdk.mcpEnabled wires the Eluvix MCP stdio server identity-scoped to the requesting user with a read-only default allowlist (mcpEnabledTools overrides). Limitation, verified against the SDK source: LocalOpenAIAgentConfig cannot send an Authorization header, API key, or x-eluvix-hops (model + base_url only, HTTP inside the compiled harness binary), so openai mode pointed at the Eluvix gateway (:3588) or desktop daemon (:3001) is refused explicitly — nested dispatch back into the gateway is not supported in v1; use the MCP tools for routed access. Standalone SDK use also works: LiteRTAgentConfig manages the LiteRT-LM lifecycle itself (do not point LocalOpenAIAgentConfig at litert-lm serve; routing Eluvix traffic TO a litert-lm serve you run is the litert upstream).',
          code: {
            language: 'python',
            content: `# pip install google-antigravity==0.1.24 litert-lm
# litert-lm import --from-huggingface-repo=litert-community/gemma-4-26B-A4B-it-litert-lm \
#   gemma-4-26B-A4B-it-web.litertlm gemma4-26b
import asyncio
import os
from google.antigravity import Agent, LiteRTAgentConfig, LiteRTBackend

async def main():
    config = LiteRTAgentConfig(
        model_path=os.path.expanduser(
            "~/.litert-lm/models/gemma4-26b/model.litertlm"
        ),
        backend=LiteRTBackend.GPU,  # or LiteRTBackend.NPU
        enable_speculative_decoding=True,
    )
    async with Agent(config=config) as agent:
        response = await agent.chat("Explain Python generators.")
        async for token in response:
            print(token, end="", flush=True)

asyncio.run(main())

# Path 2 — unauthenticated local server (Ollama / LM Studio):
#   from google.antigravity import Agent, LocalOpenAIAgentConfig
#   config = LocalOpenAIAgentConfig(
#       model="gemma4:26b", base_url="http://localhost:11434/v1"
#   ).lightweight()
# NOTE: no Authorization/api_key parameter exists — this cannot
# authenticate to the Eluvix gateway (:3588) or desktop daemon.`,
          },
        },
        {
          title: 'CrewsAIdarr (cai) Harness — Driven Coding Runs in a Git Repo',
          body: 'The cai kind (model harness/cai) drives the operator-installed cai CLI (CrewsAIdarr, the aider fork; pip install crewsaidarr — Eluvix never bundles it) as a one-shot batch agent in a real git repo: one task per spawn (cai --message … --yes --no-check-update --no-auto-commits), argv arrays only, cwd canonicalised to the target repo (symlink aliases resolve to the same root; Eluvix state directories are refused). The run model calls flow back through this gateway: the child environment is the scrubbed buildChildEnv plus exactly OPENAI_API_BASE (gatewayUrl, default http://127.0.0.1:3588/api/v1 — never the :3580 redirect listener) and one scoped elx_ key from the upstream apiKey, injected into the direct child only. The key must be chat-scoped, spend-capped, and owned by a distinct userId; the admin password, unknown keys, and wrong-scope keys are refused. Approvals: --yes pre-approves file tools only (cai --yes explicitly excludes CLI commands); shell is denied unless harness.cai.allowShell is set (--yes-always-commands; --yolo is never emitted and is rejected in operator args); orchestrate/delegate are stripped from autoApproveTools unless allowOrchestrate; auto-commit is off so the working-tree diff is reviewed before anything lands; read-only maps to --dry-run. The git diff is the source of truth — cai exit code is not a pass/fail signal (a dead gateway retries ~72s then exits 0 with no edits), so the adapter snapshots git status before/after and reports per-file results; exit 0 with an empty diff is reported as no-edits. Usage is measured from request_logs by key owner over the run window and disclosed as such; unmeasured usage reports zeros, never estimates. Response headers X-Eluvix-Cai-Files-Changed, X-Eluvix-Cai-Exit-Code, X-Eluvix-Cai-Repo. Batch timeout timeoutMs defaults to 15m (bounded 1m–1h) with SIGTERM then SIGKILL; stdout is capped at 8 MiB. The Phase 3 MCP seam is available via harness.mcpServers (passed through a 0600 temp file, key header only for loopback/LAN endpoints) or harness.cai.mcpEnabled (local eluvix-mcp stdio for the key owner), so driven runs recall/store memory through the T5 gate. Locality is cloud by default, fail closed; providerIsLocal true is the operator assertion for local-only egress. Live verification is operator-run: see docs/cai-harness-runbook.md (not yet run live).',
          code: {
            language: 'json',
            content: `// Upstream entry (model: "harness/cai"). The apiKey is a
// chat-scoped, spend-capped elx_ key with its own owner userId —
// a SecretRef is preferred.
{
  "id": "cai-1",
  "name": "CrewsAIdarr",
  "type": "harness",
  "endpoint": "cai://local",
  "models": ["harness/cai"],
  "apiKey": "env:CAI_HARNESS_ELX_KEY",
  "harness": {
    "kind": "cai",
    "approvals": "auto-approve-readonly",
    "cai": {
      "repoPath": "/home/operator/src/my-repo",
      "model": "openai/auto",
      "mcpEnabled": true
    }
  }
}`,
          },
        },
        {
          title: 'Harness² Harness — Deep/Batch Recursive Refinement (Eluvix → Harness²)',
          body: 'Harness² (google-research/harness2, Apache-2.0, pinned commit 6868817518876de8fd170c6a8354daca273b6191 — upstream has no releases) is recursive harness refinement: an executor agent attempts the task while an improver model proposes, probes, and composes edits to the harness around it, then a selector picks the final deliverable. The harness2 kind (model harness/harness2) wraps it as a deep/batch-tier node. Harness² ships no single-task prompt CLI, so Eluvix ships a Python runner (assets/harness2-runner.py, JSON spec on stdin, JSON-lines events on stdout) that implements the upstream BenchmarkAdapter protocol for one ad-hoc task and drives core.schedule.run_task — k base rollouts, one recursion mode, blind selection, summary.json artifacts, no judge (selection is proposer-based, so no Vertex judge credentials are needed). The runner executes under the operator\'s own Python where the operator installed Harness²; Eluvix never bundles or vendors Harness² or any benchmark. This integration is built on Harness². Executor: OpenCode by default (pinned checkout via bun; solver/improver in provider/model syntax, default eluvix/qwen2.5-coder routed back through this gateway, improver defaults to solver), or Codex against the Eluvix Responses API (gatewayUrl, default http://127.0.0.1:3588/api/v1; only function tools translated, reasoning items not round-tripped). Recursion k defaults to 1 (bounded 1–5), mode parallel (default) or sequential; each task is roughly 4k executor rollouts plus 3k improver sessions. Each rollout works on an isolated workspace copy (per-request under the XDG data dir unless workspaceDir is configured; the source is never mutated) and writes its deliverable under output/; extraction reads output/* text files from the selected run, falling back heuristically to the executor final message. Response headers X-Eluvix-Harness2-Run and X-Eluvix-Harness2-Usage (reported when artifacts expose cost, otherwise unknown — token counts are not exposed and never invented). Batch timeout timeoutMs defaults to 30m (bounded 1m–4h) and replaces the interactive router timeout; abort/timeout kills the whole process group. Tool-bearing requests are refused, approval policy never refuses dispatch. Auth is a chat-scoped, spend-capped, revocable elx_ key on the upstream apiKey (literal or SecretRef), injected into the direct child environment only, never argv; upstream ELUVIX_API_KEY is not scrubbed, so it reaches the executor/improver and the agent shell — the cap is the hard spend bound. Locality is cloud by default, fail closed: providerIsLocal true is the operator assertion that every reachable model is local, and only then does the node satisfy local-only egress. Executor network access is unrestricted upstream and Codex runs with approvals/sandbox disabled; the editor diagnostics warn on every Harness² node. Opt-in only — not in shipped default configs. Live dispatch proven on both executors against a local Ollama model (qwen3:4b-instruct-2507-q4_K_M on CPU): OpenCode 2026-12-22, Codex 2026-12-23 (codex-cli 0.144.6 musl on Xeon X5550, shipped runner, gateway Responses API, HTTP 200 in 112 minutes, run h2-65394d3e, stages inv1/dom1/c1, selection c1, kept_base). Caveats: Codex tool calls, output/answer.md extraction, improver-actually-improving, k>1, and parallel mode remain unproven at 4B (deliverable via labelled final-message fallback). Operational notes: dispatch with a client-origin key (harness-origin keys trip the loop guard), raise the switchyard time-to-first-token timeout for CPU inference, and set OLLAMA_CONTEXT_LENGTH to fit the OpenCode prompt (16384 worked; 4096 default does not). Keep the key cap low — recursion multiplies calls. For the reverse direction (Eluvix serving solver/improver to a benchmark sweep), see the Configurator recipe.',
          code: {
            language: 'json',
            content: `// Upstream entry (model: "harness/harness2"). The apiKey is a
// chat-scoped, spend-capped elx_ key — a SecretRef is preferred.
{
  "id": "harness2-deep",
  "name": "Harness² Deep Tier",
  "type": "harness",
  "endpoint": "harness2://deep",
  "models": ["harness/harness2"],
  "apiKey": "env:ELUVIX_HARNESS2_KEY",
  "harness": {
    "kind": "harness2",
    "approvals": "surface",
    "sessionMode": "per-request",
    "harness2": {
      "home": "/home/operator/harness2",
      "executor": "opencode",
      "solverModel": "eluvix/qwen2.5-coder",
      "k": 1,
      "mode": "parallel"
    }
  }
}`,
          },
        },
        {
          title: 'Infinite Loop Guard & Hop Limiter (x-eluvix-hops)',
          body: 'When autonomous agents call tools that query gateways, recursive routing loops can burn millions of tokens in minutes. Eluvix tags harness requests with origin: "harness" and increments x-eluvix-hops. If hops >= threshold (default 2), Eluvix rejects the request with HTTP 429 Loop Detected and code agent_recursion_limit_exceeded.',
          code: {
            language: 'json',
            content: `// Rejection payload when agent recursion threshold is reached:
{
  "error": {
    "message": "Potential agent routing loop detected: hop count (2) exceeds maximum allowed threshold (2).",
    "type": "loop_detected_error",
    "code": "agent_recursion_limit_exceeded"
  }
}`,
          },
        },
      ],
    },
  },
  {
    id: 'memory',
    title: 'Memory & Context Engine',
    category: 'Agent Ecosystem',
    icon: '🧠',
    badge: 'NEW',
    summary: 'Long-term episodic context recall, temporal knowledge graphs, and hybrid RAG with OpenViking, Graphiti, LightRAG, Cognee, Supermemory, Mem0, Claude-Mem, MemPalace, and SQLite.',
    content: {
      overview: 'Eluvix features an automated two-phase memory lifecycle: pre-routing recall (injecting relevant user context and static corpus RAG before the prompt hits the model) and post-routing session commits (persisting facts and temporal episodes).',
      subsections: [
        {
          title: 'Supported Memory & Graph Providers',
          body: 'Switch seamlessly between 9 pluggable memory backends in the Memory Node or RouterConfig:',
          table: {
            headers: ['Provider', 'Default Endpoint', 'Architecture & Strengths'],
            rows: [
              ['openviking', 'http://localhost:1933', 'Hierarchical L0/L1/L2 context database with viking:// semantic URIs'],
              ['graphiti', 'http://localhost:8003', 'Bi-temporal knowledge graph tracking time-stamped episodes and evolving facts'],
              ['lightrag', 'http://localhost:9621', 'Dual-level entity/relation graph + vector RAG for technical documentation'],
              ['cognee', 'http://localhost:8004', 'Extract-Cognify-Load (ECL) graph pipeline turning unstructured docs into graphs'],
              ['supermemory', 'https://api.supermemory.ai', 'Low-latency hosted or self-hosted universal memory API'],
              ['mem0', 'http://localhost:8888', 'Fact-extraction and user personalization vector memory'],
              ['claudemem', 'http://127.0.0.1:37700 + uid % 100 (auto-detected)', 'Recall-only claude-mem worker API; per-user project eluvix:<userId>, token via X-Claude-Mem-Token'],
              ['mempalace', 'http://127.0.0.1:8765/mcp', 'Local-first verbatim memory (wings/rooms/drawers) over MCP Streamable HTTP; start the hub with `mempalace serve --host 127.0.0.1 --port 8765`, per-user wing eluvix:<user>-<context>, token via MEMPALACE_MCP_HTTP_TOKEN'],
              ['builtin', 'Embedded SQLite FTS5', 'Zero-dependency local BM25 full-text memory store (~/.config/eluvix)'],
            ],
          },
        },
        {
          title: 'OpenViking Hierarchical Memory (Volcengine / ByteDance)',
          body: 'OpenViking represents context hierarchically across three tiers: L0 (ultra-compact semantic pointers, 10-30 tokens), L1 (structural outlines and categorized summaries, 50-150 tokens), and L2 (raw textual content, code references, and quotes). Memories are addressed via semantic URIs: viking://user/{userId}/memories.',
          code: {
            language: 'bash',
            content: `# Spin up OpenViking context database
docker compose --profile memory up -d

# OpenViking listens on port 1933:
# POST http://127.0.0.1:1933/api/v1/search/find
# POST http://127.0.0.1:1933/api/v1/sessions/{id}/commit`,
          },
        },
        {
          title: 'Built-in Embedded SQLite Memory',
          body: 'For zero-dependency local deployments without extra Docker containers, Eluvix includes an embedded SQLite memory engine stored in ~/.config/eluvix/memory.db with token-overlap, phrase matching, and user isolation.',
        },
        {
          title: 'Memory Egress Guard (Privacy Firewall)',
          body: 'Stored user memories often contain proprietary code snippets or private user preferences. Eluvix protects against sovereign memory leakage when routing to 3rd-party cloud providers:',
          table: {
            headers: ['Cloud Mode', 'Action on Cloud Dispatch', 'Guarantee'],
            rows: [
              ['filter (Default)', 'Deep-inspects recalled blocks and scrubs credentials/PII before cloud forwarding', 'Preserves relevant non-sensitive context while stripping secrets'],
              ['strip', 'Completely removes the <recalled_context> block before dispatching to cloud providers', 'Strict zero-leakage guarantee; memory is strictly reserved for local sovereign models'],
            ],
          },
        },
        {
          title: 'Memory REST API (/api/v1/memory)',
          body: 'Manage memories programmatically: search (GET), save a note (POST with content), and commit a session transcript (POST with action "commit"); delete one item or clear all with DELETE (?id= or ?clearAll=true). Identity always comes from the caller\'s session or API key — a userId in the query string or body is ignored.',
          code: {
            language: 'bash',
            content: `# Search user memory (limit defaults to 50, clamped to 1-200)
curl -k "https://127.0.0.1:3588/api/v1/memory?query=react%20state&limit=50" \\
  -H "Authorization: Bearer <ADMIN_PASSWORD>"

# Save a preference (no action field: any POST without action "commit" saves content)
curl -k -X POST https://127.0.0.1:3588/api/v1/memory \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <ADMIN_PASSWORD>" \\
  -d '{"content": "Always use Tailwind CSS for styling"}'

# Commit a session transcript to the active memory provider
curl -k -X POST https://127.0.0.1:3588/api/v1/memory \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <ADMIN_PASSWORD>" \\
  -d '{"action": "commit", "sessionId": "sess_frontend_123"}'`,
          },
        },
      ],
    },
  },
  {
    id: 'security',
    title: 'Security & Privacy Guards',
    category: 'Security & Privacy',
    icon: '🛡️',
    summary: 'Real-time in-flight PII redaction, prompt injection firewall (DeBERTa/BGE), secret redaction, and named key scoping.',
    content: {
      overview: 'Eluvix operates as a sovereign security perimeter between client applications and AI models, intercepting data leaks, adversarial attacks, and credential exposure.',
      subsections: [
        {
          title: 'Privacy Guard Formatting Styles',
          body: 'The Privacy Guard scrubs sensitive entities using three customizable formatting styles:',
          table: {
            headers: ['Style', 'Transformation Example', 'Preserved Properties'],
            rows: [
              ['token (Default)', '[REDACTED_API_KEY], [REDACTED_SSN]', 'Preserves semantic entity references for model reasoning'],
              ['asterisk', 'sk-••••••••, •••-••-1234', 'Preserves prefixes/suffixes for human readability'],
              ['hash', '[HASH:e3b0c44298fc...]', 'Deterministic SHA-256 digest allows cross-turn entity resolution without exposing PII'],
            ],
          },
        },
        {
          title: 'Semantic Guard (Adversarial Firewall)',
          body: 'Using transformer classifiers (DeBERTa-v3, BGE-Small), Semantic Guard inspects incoming prompts for instruction overrides, DAN jailbreak personas, system prompt exfiltration probes, and obfuscated Base64 attacks. Actions include block (400 Bad Request), strip, divert (honeypot), or warn.',
        },
        {
          title: 'Request Hardening: Host, Ports & Admin Gates',
          body: 'A Host header carrying userinfo (127.0.0.1:PORT@evil.com) is rejected outright, so it can no longer slip past the local-host allowlist. PORT and HTTP_PORT are validated as integers 1–65535; a bad value logs a clear error and falls back to the default instead of crashing. Docker up/down/logs require a real admin identity (ELUVIX_ADMIN_TOKEN env, an admin bearer token, or an admin/operator session or key) and fail closed when no admin token is configured — the old loopback dev bypass is gone.',
        },
        {
          title: 'Named API Keys (keys.json & /api/v1/keys)',
          body: 'Manage hashed, scoped named keys in ~/.config/eluvix/keys.json via the admin-only /api/v1/keys CRUD API and Configurator Keys tab—supporting per-key userId scoping, origin tagging (client vs harness), scopes, expiresAt, maxDailySpendUsd, rpm, and Paperclip companyIds, maxTier, maxCostPer1kUsd, and SecretRef hmacSecret policies (env:, file:, bao:, vault:, keychain:). Scopes are enforced per route, not just on chat: embeddings requires the embeddings scope, audio routes the audio scope, image generation the images scope, and MCP POST the mcp scope — a readonly or wrongly-scoped key gets 403 (API key lacks required "<scope>" scope.). A maxDailySpendUsd cap is enforced against the key owner\'s rolling 24h spend read from the request logs; exceeding it is 429 (budget-exceeded). Config API responses redact observability secrets (the Langfuse secret key and Authorization headers) to *Configured flags, and posting a redacted config back preserves the stored values instead of dropping them.',
        },
      ],
    },
  },
  {
    id: 'multimodal',
    title: 'Multimodal Vision & ComfyUI Media Synthesis',
    category: 'Core Architecture',
    icon: '👁️',
    badge: 'VISION + COMFYUI',
    summary: 'Route visual understanding inputs to VLM backends and synthesize sovereign local images, video clips, and 3D meshes through ComfyUI (:8188).',
    content: {
      overview: 'Eluvix natively supports both directions of multimodal AI: analyzing visual inputs (OpenAI image_url blocks) on vision-capable LLMs and synthesizing high-resolution images, video clips, and 3D assets via local ComfyUI workflow DAGs.',
      subsections: [
        {
          title: 'Image Extraction & Vision Input Routing',
          body: 'When a chat request contains image_url inputs, Eluvix parses high-detail vs low-detail dimensions, calculates visual token overhead, filters out text-only models, and routes to vision-capable engines such as Ollama (llava, llama3.2-vision), vLLM (Qwen2-VL, Pixtral), Gemini 4 Carbon, GPT-4o, or Claude.',
        },
        {
          title: 'ComfyUI Local Media Synthesis (:8188)',
          body: 'Eluvix exposes an OpenAI-compatible POST /api/v1/images/generations endpoint backed by local ComfyUI servers on port 8188, complete with optional local LLM prompt expansion, ArtCraft headless post-processing, and an HTTPS-safe media proxy (/api/v1/images/view):',
          table: {
            headers: ['Workflow Preset', 'Target Modality', 'Pipeline Highlights'],
            rows: [
              ['flux-txt2img', 'Image Generation', 'FLUX.1-dev / Schnell DualCLIPLoader + FluxGuidance + KSampler high-fidelity synthesis'],
              ['sdxl-txt2img', 'Image Generation', 'SDXL 1024x1024 base checkpoint KSampler + VAEDecode workflow'],
              ['wan21-txt2vid', 'Video Synthesis', 'Wan 2.1 text-to-video latent sequence generation on local VRAM'],
              ['hunyuan3d-mesh', '3D Mesh Asset', 'Hunyuan3D single-prompt 3D geometry/mesh generation'],
              ['custom-json', 'Custom ComfyUI API DAG', 'Inject any exported ComfyUI API format JSON with {{POSITIVE_PROMPT}}, {{SEED}}, {{WIDTH}}, {{HEIGHT}} tokens'],
            ],
          },
        },
        {
          title: 'Headless Sovereign Audio: Whisper STT & Kokoro/Piper TTS',
          body: 'Wire an AudioVoiceNode onto the canvas to power OpenAI-compatible POST /api/v1/audio/transcriptions (multipart/form-data to Speaches faster-whisper :8005, Whisper.cpp, or Lemonade) and POST /api/v1/audio/speech (streaming WAV/MP3/OPUS/FLAC/PCM from Kokoro-FastAPI :8880 or Piper) with PrivacyGuard scrubbing on transcripts and TTS inputs.',
        },
      ],
    },
  },
  {
    id: 'tools',
    title: 'Native Tools & Sovereign MCP Server',
    category: 'Integration & API',
    icon: '🔧',
    summary: 'Expose Eluvix itself as a Streamable-HTTP (/api/v1/mcp) and stdio (eluvix-mcp) MCP 2025-06-18 server, multiplex downstream MCP tools, and discover secrets via OpenBao.',
    content: {
      overview: 'Eluvix operates both as an MCP security firewall for downstream tool servers AND as a native Model Context Protocol (2025-06-18) server exposing Sovereign AI OS routing, media synthesis, audio, memory, and cluster telemetry to Claude Code, Cursor, Antigravity (agy), and OpenCode.',
      subsections: [
        {
          title: 'Eluvix Native MCP Server (/api/v1/mcp & eluvix-mcp)',
          body: 'Connect any MCP client over Streamable-HTTP (POST /api/v1/mcp with an mcp-scoped Bearer/x-api-key credential; GET returns discovery metadata, while GET with Accept: text/event-stream and DELETE return 405 Allow: POST) or local stdio (agy-node / node <checkout>/packages/router-core/dist/mcp-stdio.js --user <userId>, or eluvix-mcp --user <userId> once linked globally; do not use npx eluvix-mcp since @eluvixos/router-core is not published to npm). The stdio server negotiates MCP protocol versions (2025-06-18, 2025-03-26, 2024-11-05), emits initialize instructions, caches config.json by mtimeMs, handles concurrent requests and notifications/cancelled, exits cleanly on EPIPE, and optionally bridges to a live :3588 gateway via --remote <url> --fallback-local. Exposes 17 annotated tools: eluvix_route_chat, eluvix_generate_media (supports sandboxed output_path/output_dir & include_inline_image on local stdio), eluvix_transcribe_or_speak (supports local audio_path for transcribe & sandboxed output_path/output_dir for speak on stdio), eluvix_explain_route, eluvix_list_models, eluvix_privacy_scrub, eluvix_embeddings, eluvix_rerank, eluvix_run_eval, eluvix_memory_query (supports external memory providers + builtin fallback), eluvix_memory_store, eluvix_multica_memory_store, eluvix_cluster_telemetry (user-scoped rolling spend), plus switchyard_capabilities, switchyard_classify_task, switchyard_explain_route, and switchyard_recommend_assignee — alongside 6 sanitized eluvix:// resources (eluvix://topology/upstreams, eluvix://telemetry/vram-arbiter, eluvix://telemetry/bandit-arms, eluvix://telemetry/cluster, eluvix://observability/spend, eluvix://config/topology), resource template resources/templates/list (eluvix://route-explain/{prompt}), and MCP 2025-06-18 sampling/createMessage builders. Google Antigravity users can install the bundled plugin in plugins/eluvix/ (including its progressive-disclosure Antigravity skill at skills/eluvix/SKILL.md and references/ playbooks) via node scripts/install-antigravity-plugin.mjs; forwarding via agy CLI propagates ELUVIX_HOPS so nested x-eluvix-hops >= 2 loops are blocked. Multica and Paperclip agents share the same gated memory context (all memory writes pass the forced T5 gate: injection blocked fail-closed, PII redacted), and HTTP callers have allowLocalFileIo: false enforced.',
        },
        {
          title: 'Built-in Native Tools',
          body: 'Eluvix includes built-in native tools exposed via /api/v1/tools: a safe AST math calculator (no eval()) and a web scraper with SSRF protection preventing access to private RFC 1918 subnets and localhost.',
        },
        {
          title: 'Agent Gateway & MCP Security',
          body: 'The Agent Gateway acts as an MCP firewall: it enforces access policies (restrictive, permissive, open), filters tools by whitelist or blacklist, and sanitizes tool return outputs before feeding data back to the LLM.',
        },
        {
          title: 'Secrets Discovery (OpenBao / HashiCorp Vault)',
          body: 'The /api/secrets/discover endpoint queries OpenBao or Vault to dynamically resolve credentials and inject them into MCP subprocess environments without storing secrets in plain text.',
        },
      ],
    },
  },
  {
    id: 'playground',
    title: 'Playground 2.0: Streaming, Vision & Media Studio',
    category: 'Hardware & Platform',
    icon: '🧪',
    badge: '2.0',
    summary: 'Real-time SSE streaming workbench with live TTFT & tok/s speedometer, Vision drag-and-drop, ComfyUI Image/Media Studio, and A/B Split Arena.',
    content: {
      overview: 'Playground 2.0 (at /playground) is a multimodal evaluation studio for streaming completions, inspecting routing headers, testing Vision attachments, generating ComfyUI media, and running side-by-side A/B model benchmarks.',
      subsections: [
        {
          title: 'Playground 2.0 Workbench Modes',
          body: 'Switch seamlessly between interactive testing modes directly from the Playground header:',
          table: {
            headers: ['Feature', 'Mode / Control', 'Description'],
            rows: [
              ['Real-Time SSE Speedometer', 'Chat Mode (stream: true)', 'Live token-by-token streaming with instantaneous TTFT (ms), throughput (tok/s), and X-Eluvix-* header badges'],
              ['Multimodal Vision Dropzone', 'Drag & Drop / Paste / 📎', 'Attach PNG/JPEG/WEBP images via drag-and-drop or clipboard paste to dispatch OpenAI image_url content arrays'],
              ['Image / Media DAG Studio', '🎨 Image / Media Studio', 'Invoke POST /api/v1/images/generations with preset selector (Flux, SDXL, Wan 2.1, Hunyuan3D), aspect ratios, seed, and gallery download'],
              ['A/B Split Arena', '⚔️ A/B Arena Toggle', 'Fire identical prompts concurrently to Model A vs Model B and click Vote Winner to update Thompson Bandit posteriors and persist PrivacyGuard-scrubbed DPO preference pairs'],
              ['Reasoning & Code Renderer', 'Built-in Parser', 'Collapsible <think> reasoning trace accordions and copyable fenced code blocks with language badges'],
            ],
          },
        },
      ],
    },
  },
  {
    id: 'api',
    title: 'Universal Wire-Protocol API Reference',
    category: 'Integration & API',
    icon: '🔌',
    summary: 'Complete REST specifications for OpenAI Chat, stateful /v1/responses, Anthropic /v1/messages, /v1/embeddings, Headless Audio STT/TTS, ComfyUI Media, MCP Server, Golden Evals, SFT/DPO Export, and Prometheus.',
    content: {
      overview: 'Eluvix is a polyglot wire-protocol AI gateway accepting both Authorization: Bearer and Anthropic x-api-key headers across OpenAI Chat Completions, OpenAI Stateful Responses, Anthropic Messages, Matryoshka Embeddings, Headless Audio STT/TTS, ComfyUI Media, and Streamable-HTTP MCP.',
      subsections: [
        {
          title: 'Endpoint Overview',
          body: 'Core REST endpoints exposed under /api/v1 (and /v1):',
          table: {
            headers: ['Path', 'Method', 'Description'],
            rows: [
              ['/api/v1/chat/completions', 'POST', 'OpenAI-compatible streaming SSE and non-streaming chat completions with capability-tier aliasing, trajectory step tiering, and Paperclip enforcement'],
              ['/api/v1/messages', 'POST', 'Native Anthropic Messages API (thinking, tool_use, image blocks, message_start/content_block_delta SSE, x-api-key auth, Paperclip scoping)'],
              ['/api/v1/responses', 'POST', 'OpenAI Stateful Responses API with SQLite previous_response_id conversation chaining, store: false privacy support, and Paperclip scoping'],
              ['/api/v1/responses/:id', 'GET / DELETE', 'Retrieve or purge a user-scoped stateful response chain from SQLite response_store'],
              ['/api/v1/embeddings', 'POST', 'OpenAI-compatible vector embeddings with PrivacyGuard PII scrubbing and L2-normalized Matryoshka dimensions pinning; requires the embeddings scope (readonly or wrongly-scoped keys get 403)'],
              ['/api/v1/audio/transcriptions', 'POST', 'Headless Speech-to-Text (multipart/form-data -> json, verbose_json, text, srt, vtt) via Speaches / Whisper; requires the audio scope (readonly or wrongly-scoped keys get 403)'],
              ['/api/v1/audio/speech', 'POST', 'Headless Text-to-Speech binary audio streaming (mp3, wav, opus, flac, aac, pcm) via Kokoro / Piper; requires the audio scope (readonly or wrongly-scoped keys get 403)'],
              ['/api/v1/images/generations', 'POST', 'OpenAI-compatible local image, video, and 3D synthesis via ComfyUI (:8188); requires the images scope (readonly or wrongly-scoped keys get 403)'],
              ['/api/v1/images/view', 'GET', 'SSRF-guarded HTTPS proxy for ComfyUI generated outputs (PNG, WEBP, MP4, GLB)'],
              ['/api/v1/mcp', 'GET / POST', 'Streamable-HTTP Model Context Protocol (2025-06-18) server exposing 7 Sovereign Eluvix tools; POST requires the mcp scope and refuses readonly keys'],
              ['/api/v1/evals/run', 'POST', 'Execute $0.00 deterministic dry-run or live Golden Eval regression suites (including paperclip-org-governance) against saved or unsaved RouterConfig; readonly keys are restricted to dry-run and configOverride is validated (invalid overrides are 400)'],
              ['/api/v1/export', 'GET', 'Export user-scoped datasets in ?format=chat|sft|dpo&minScore=0.8 JSONL for Unsloth / TRL / Axolotl'],
              ['/api/v1/distillation/vote', 'POST', 'Record human A/B Arena preference votes into Thompson Bandit posteriors and DPO distillation_pairs'],
              ['/api/v1/route-explain', 'POST', 'Dry-run Switchyard trace explaining modality, complexity, Paperclip bias/step-tier, budget guards, and chosen upstream'],
              ['/api/v1/observability', 'GET / POST / DELETE', 'Fetch live telemetry, dailyRollups, and Paperclip runs, or prune raw logs (?olderThanDays=N) while preserving telemetry_daily_rollups and audit_events'],
              ['/api/v1/keys', 'GET / POST / DELETE', 'Admin-only Scoped API Key & Paperclip Policy Manager (masks literal hmacSecret while keeping SecretRef pointers readable)'],
              ['/api/v1/metrics', 'GET', 'Prometheus 0.0.4 text exposition endpoint (includes eluvix_vram_evictions_total & spend gauges)'],
              ['/api/v1/audit', 'GET', 'Tamper-evident SHA-256 hash-chained security audit log (?verify=1 verifies cryptographic chain integrity)'],
              ['/api/v1/ztagent', 'GET / POST', 'ZTAgent Zero-Trust containment summary, contained identities, manual containment, and sidecar probing'],
              ['/api/v1/briefing', 'GET', 'Secretary executive briefing (supports `?peek=1`, `?tz=<IANA>`, `?format=audio`, `?voice=<id>`)'],
              ['/api/v1/briefing/speak', 'POST', 'Synthesize spoken Secretary briefing or custom text via TTS (`report` + `audio` scopes)'],
              ['/api/v1/calendar/sync', 'POST', 'Sync read-only `.ics` feeds and bidirectional CalDAV (`domain-write` required for push)'],
              ['/api/v1/delegate', 'GET / POST', 'List and create Multica coder/designer delegations (ZTAgent-gated)'],
              ['/api/v1/ztagent/identities/:subject', 'DELETE', 'Admin unblock of a locally (and optional sidecar) contained subject'],
              ['/api/v1/files', 'GET / POST', 'Upload and list OpenAI-compatible JSONL batch input/output files in SQLite batch_files'],
              ['/api/v1/files/:id/content', 'GET', 'Download raw JSONL batch input, output, or error file content'],
              ['/api/v1/batches', 'GET / POST', 'Create and list OpenAI-compatible asynchronous /v1/batches jobs with CooperativeVramArbiter yielding'],
              ['/api/v1/batches/:id', 'GET / POST', 'Retrieve status/counts or cancel an in-flight batch job'],
              ['/api/v1/rerank', 'POST', 'Cohere / Jina / vLLM compatible cross-encoder & sovereign BM25 reranker with PrivacyGuard PII scrubbing'],
              ['/api/v1/prompts', 'GET / POST', 'Versioned Prompt Registry with @staging / @production aliases and eval-score promotion gates'],
              ['/api/v1/webhooks', 'GET / POST / DELETE', 'Register, test, and delete HMAC-SHA256 signed alerting webhooks (Slack, Discord, ntfy, JSON)'],
              ['/api/v1/models', 'GET', 'Lists all active local and cloud models with capability tags'],
              ['/api/v1/memory', 'GET / POST', 'Search, add, commit, or clear user memory records'],
              ['/api/v1/layouts', 'GET / POST', 'Read and save visual routing canvas topologies; caller identity is enforced (401 unauthenticated, 403 readonly mutations) and GET no longer returns the layouts directory path'],
              ['/api/v1/config', 'GET / POST', 'Read the active RouterConfig (admins see raw config; others get apiKeys as configured flags) or hot-reload it; POST deep-merges nested sections (arrays/scalars replace wholesale) and fails loudly on persistence errors; ?authoritative=1 replaces wholesale'],
            ],
          },
        },
        {
          title: 'Custom Response Headers',
          body: 'Every completion includes diagnostic headers detailing routing, protocol translation, cascade verification, and financial governance metadata:',
          table: {
            headers: ['Header', 'Value Description'],
            rows: [
              ['X-Eluvix-Upstream', 'ID of the upstream engine that executed the request (e.g. ramalama, comfyui, ollama, openai-cloud)'],
              ['X-Eluvix-Model-Alias', 'Emitted when virtual vendor model aliasing maps a requested cloud SKU (e.g. claude-3-5-haiku) onto an available local/tier engine'],
              ['X-Eluvix-Cascade', 'Speculative Cascade outcome: draft-accepted ($0.00 local draft verified) or escalated-verifier (clean frontier escalation)'],
              ['X-Eluvix-Cascade-Confidence', 'Heuristic + logprob verification score (0.00-1.00) evaluated on the buffered draft'],
              ['X-Eluvix-Complexity', 'Complexity grade assigned by Switchyard (1-4: simple, moderate, heavy, frontier)'],
              ['X-Eluvix-Embedding-Dimensions', 'Output vector dimensionality after Matryoshka L2-normalized truncation on /api/v1/embeddings'],
              ['X-Eluvix-Cache-Read-Tokens', 'Prompt cache read input tokens (discounted by cacheReadMultiplier, default 90% off)'],
              ['X-Eluvix-Cache-Write-Tokens', 'Prompt cache creation/write input tokens on Anthropic or prefix-cached upstreams'],
              ['X-Eluvix-Schema-Validation', 'Structured Output JSON Schema enforcement status (passed, repaired, escalated, failed)'],
              ['X-Eluvix-Output-Guard', 'Output Guardrail & streaming SSE DLP inspection status (clean, redacted, blocked)'],
              ['X-Eluvix-Output-Redactions', 'Count of leaked secrets, PII tokens, or policy regex matches redacted from model output'],
              ['X-Eluvix-Trace-Id', '128-bit W3C / OpenTelemetry trace ID exported via OTLP/HTTP JSON or Langfuse'],
              ['X-Eluvix-Engine-Load', 'Live local engine load telemetry (engine, waiting queue, running requests, KV ratio, warm VRAM status, score delta)'],
              ['X-Eluvix-Rerank-Model', 'Model identifier that scored a /api/v1/rerank request'],
              ['X-Eluvix-Prompt', 'Resolved versioned Prompt Registry template identifier (e.g. sec-triage@v3)'],
              ['X-Eluvix-Audit-Chain-Valid', 'Boolean cryptographic verification result on GET /api/v1/audit?verify=1'],
              ['X-Eluvix-ZTAgent-Mode', 'Zero-Trust enforcement mode (`observe`, `inline`, `enforced`) when ZTAgent Gate is enabled'],
              ['X-Eluvix-ZTAgent-Decision', 'Zero-Trust gate outcome (`allow`, `warn`, `block`, `contain`)'],
              ['X-Eluvix-ZTAgent-Contained', 'Boolean indicating whether the caller identity is locally contained'],
              ['x-eluvix-persona', 'Resolved active persona id (`secretary`, `coder`, `designer`, or custom)'],
              ['x-eluvix-manifest', 'Secretary scope manifest id governing the request (Phase 1a)'],
              ['x-eluvix-scope', 'Secretary scope (health/projects/family/personal/side-conversation/briefing)'],
              ['x-eluvix-persona-voice', 'Resolved TTS voice profile for the active persona (e.g. `af_bella`)'],
              ['x-eluvix-secretary-tool-calls', 'Comma-separated list of built-in Secretary tools auto-executed during the chat turn'],
              ['X-Eluvix-Cost-USD', 'Estimated USD cost recorded in SQLite telemetry for this request'],
              ['X-Eluvix-Rolling-24h-Spend-USD', 'Current rolling 24-hour cumulative cloud spend in USD when maxDailySpendUsd is active'],
              ['X-Eluvix-Budget-Fallback', 'Emits local-sovereign when Switchyard soft-fails over to $0 local hardware due to 24h spend cap'],
              ['X-Eluvix-Cache', 'HIT if returned from semantic cache; BYPASS when bypassed via X-Eluvix-Cache-Bypass or Cache-Control: no-store; omitted/MISS otherwise. Harness runs (harness/* models, e.g. harness/cai) always bypass the response cache — a driven agent run is never replayed from cache'],
              ['X-Eluvix-Memory', 'Active context memory provider (openviking, mem0, claudemem, sqlite, none)'],
              ['X-Eluvix-Harness', 'Agent harness identifier if routed to agent loop (trueforge, opencode, acp)'],
              ['/api/v1/calendar', 'GET / POST', 'Secretary calendar events (SQLite, user-scoped); named key needs calendar + persona:secretary scopes (admin/session pass)'],
              ['/api/v1/calendar/:id', 'GET / PATCH / DELETE', 'Fetch, update, or delete one secretary calendar event'],
              ['/api/v1/reminders', 'GET / POST', 'Secretary reminders (SQLite, user-scoped); named key needs reminders + persona:secretary scopes'],
              ['/api/v1/reminders/:id', 'GET / PATCH / DELETE', 'Fetch, update, or delete one secretary reminder'],
              ['/api/v1/mockups', 'GET / POST', 'Designer mockups: validated layout spec rendered to escaped self-contained HTML; named key needs mockup + persona:designer scopes'],
              ['/api/v1/mockups/:id', 'GET / POST', 'Fetch one mockup; POST/PATCH an accepted/rejected decision to record designer preference memory'],
              ['/api/v1/approvals', 'GET / POST', 'Approvals framework: create payload-hashed pending approvals and list them; named key needs domain-write + persona:secretary scopes'],
              ['/api/v1/approvals/:id', 'GET', 'Fetch one approval with its payload hash, expiry, and decision state'],
              ['/api/v1/secretary/manifests', 'POST', 'Mint a signed secretary scope manifest (health/projects/family/personal/side-conversation/briefing) intersecting identity scopes with the template; private scopes fail closed'],
              ['/api/v1/secretary/manifests/:id/close', 'POST', 'Close an owned scope manifest (scope switch; packets never carry over)'],
              ['/api/v1/secretary/memory', 'GET / POST', 'Memory inspector (Phase 1b): episodic FTS5 search, semantic candidates, procedural rules; POST captures gated episodic or proposes candidate/rule'],
              ['/api/v1/secretary/memory/promotions/decide', 'POST', 'Tap-only batched promotion decisions (credential-derived channel; voice/api refused)'],
              ['/api/v1/secretary/memory/forget', 'POST', 'Tap-only forget-on-word by id/scope/query with deletion proof counts'],
              ['/api/v1/secretary/memory/extract', 'POST', 'Deterministic candidate extraction, retention job, or per-scope export'],
              ['/api/v1/secretary/debrief', 'GET / POST', 'Debrief uncertainty backlog: idle surfacing, schedule/defer, enqueue'],
              ['/api/v1/secretary/debrief/resolve', 'POST', 'Tap-only one-at-a-time debrief resolution'],
              ['/api/v1/secretary/audit', 'GET', 'Owner-scoped secretary audit (Phase 1c console): manifest events + assembler included/excluded packet ids and reasons; ?limit=&manifestId=&action='],
              ['/api/v1/secretary/autonomy', 'GET / PUT', 'Per-task autonomy defaults (Phase 1c): prepare-and-tap by default, owner overrides persisted and applied at manifest mint'],
              ['/api/v1/secretary/commitments', 'GET', 'Commitments board (Phase 1c): due reminders + active delegations + pending approvals, owner-scoped and manifest-gated'],
              ['/secretary', 'GET (page)', 'Secretary console (Phase 1c): tabbed visible brain — memory browser, batched promotion tap, debrief backlog, scope/manifest editor, autonomy matrix, commitments, audit (included/excluded packets), embedded chat, forget with deletion proof; desktop parity via admin-token /api/v1/secretary/* routes + renderer card'],
              ['/api/v1/approvals/:id/decide', 'POST', 'Decide an approval (idempotent, payload-hash checked); channel derived from credential (session tap, voice-scoped key voice, other keys api), body channel refused on mismatch'],
              ['/api/v1/sandbox/execute', 'POST', 'Server-side sandbox proxy: admin:config scope; holds SANDBOX_AUTH_TOKEN server-side so it never reaches the browser, layout, or config exports'],
              ['X-Eluvix-Hops', 'Current hop count enforced by Loop Guard across nested harnesses, cascades, and MCP calls'],
              ['X-Eluvix-Step-Tier', 'Resolved intra-heartbeat trajectory step tier (fast-local, code-specialist, heavy-reasoning, frontier-verified)'],
              ['X-Eluvix-Correlation-Id', 'Correlated Paperclip run ID (x-paperclip-run-id) persisted on SQLite request_logs'],
              ['X-Eluvix-Paperclip-Priority', 'Resolved Paperclip issue priority (critical, high, medium, low)'],
              ['X-Eluvix-Paperclip-Bias', 'Comma-separated Switchyard Paperclip bias tags applied (tier-floor, local-only, budget-cascade, key-tier-ceiling, key-cost-ceiling, step:*)'],
            ],
          },
        },
        {
          title: 'cURL Example',
          body: 'Execute a chat completion with model: "auto":',
          code: {
            language: 'bash',
            content: `curl -k -X POST https://127.0.0.1:3588/api/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <ADMIN_PASSWORD_OR_NAMED_KEY>" \\
  -d '{
    "model": "auto",
    "messages": [
      { "role": "system", "content": "You are a software architect." },
      { "role": "user", "content": "Explain raft consensus in 3 bullet points." }
    ],
    "temperature": 0.3
  }'`,
          },
        },
        {
          title: 'Secretary, Designer, Approvals & Sandbox Proxy',
          body: 'Persona-scoped secretary/designer surfaces (calendar, reminders, mockups, approvals) are SQLite-backed and user-scoped, with desktop daemon parity under /v1/calendar, /v1/reminders, /v1/mockups, and /v1/approvals (admin-token routes). Named keys need the feature scope plus the matching persona scope (persona:secretary or persona:designer); admin and dashboard-session callers pass. Approvals are payload-hashed, expiring, and idempotent; the voice channel can never approve merge, payment, health, finance, or publish actions. The GitHub file-issue write-back adapter stays behind writeEnabled with dry-run as the default. POST /api/v1/sandbox/execute is the only browser-reachable sandbox path: it requires the admin:config scope and injects SANDBOX_AUTH_TOKEN server-side, so the token never appears in compiled config, layout exports, or config API responses (redacted as authTokenConfigured).',
        },
      ],
    },
  },
  {
    id: 'paperclip',
    title: 'Paperclip Agent Org Integration',
    category: 'Agent Ecosystem',
    icon: '📎',
    summary: 'Deep Paperclip integration: eluvix/* virtual models, eluvix_local OpenCode adapter with SecretRef HMAC signing, trajectory step tiering, per-company memory partitions, Safety Fuse, and multi-endpoint/Desktop parity.',
    content: {
      overview: 'Eluvix integrates with Paperclip across Tier 0 (virtual Switchyard models across /api/v1/chat/completions, /api/v1/messages, /api/v1/responses, /api/v1/route-explain, and DesktopRouterServer), Tier 1 (@eluvix/paperclip-adapter running eluvix_local with mid-run virtual tier escalation and SecretRef outbound HMAC signing), and Tier 2 (@eluvix/paperclip-plugin with 5 React UI slots, auto-with-approval proposals, Auto-Assign Safety Fuse, and SQLite Thompson + cached semantic assignee learning).',
      subsections: [
        {
          title: 'Paperclip API & Governance Endpoints (/api/v1/paperclip/* & /api/v1/keys)',
          body: 'All Paperclip integration routes require a valid Bearer token with the "paperclip" (or "*") scope (or an authenticated dashboard session for /health), enforce per-user & optional companyIds SQLite isolation (403 on cross-company access) across /chat/completions, /messages, /responses, /route-explain, and DesktopRouterServer, and cap effective Switchyard tiers/cost via per-key paperclip policies.',
          table: {
            headers: ['Method & Path', 'Description'],
            rows: [
              ['GET /api/v1/paperclip/whoami', 'Verifies key identity, Paperclip integration status, company/tier/cost ceilings, egress policy, and rolling 24h spend.'],
              ['GET /api/v1/paperclip/capabilities', 'Returns Switchyard strategy, virtual models (eluvix/*), sanitized Paperclip policy (masking literal hmacSecret while exposing hmacSigningConfigured & SecretRefs), and upstream fleet.'],
              ['POST /api/v1/paperclip/classify', 'Classifies task title/description/priority/labels into complexity, modalities, sensitivity, and suggested tier.'],
              ['POST /api/v1/paperclip/recommend-assignee', 'Ranks candidate Paperclip agents using SQLite-cached /v1/embeddings semantic fit (paperclip_embedding_cache), decayed cost-weighted Beta posteriors, 7d budget forecast (triggering paperclip.budget_forecast webhook), live load, and hierarchy affinity.'],
              ['POST /api/v1/paperclip/feedback', 'Records assignment outcome priors into paperclip_assignment_outcomes for decayed cost-weighted Thompson scoring.'],
              ['GET /api/v1/paperclip/usage/:runId', 'Aggregates authoritative token counts, dominant model, and USD cost by correlation_id for a Paperclip run (company-scoped).'],
              ['GET / POST /api/v1/paperclip/health', 'SSRF-guarded live health probe (validates DNS/host against cloud IMDS) querying Paperclip /api/health for PaperclipBridgeNode (mirrored at /v1/paperclip/health on Desktop).'],
              ['GET / POST / DELETE /api/v1/keys', 'Admin-only Scoped API Key & Policy Manager minting elx_ keys with scopes, companyIds, maxTier, maxCostPer1kUsd, and SecretRef hmacSecret bindings.'],
            ],
          },
        },
        {
          title: 'Paperclip Security, SecretRefs, Trajectory Step Tiering & Headers',
          body: 'Paperclip hmacSecret values support env:, file:, bao:, vault:, and keychain: SecretRefs (failing closed if unresolvable and never falling back to literal reference text). @eluvix/paperclip-adapter (eluvix_local) resolves SecretRef HMAC keys and signs outbound x-paperclip-* headers via signOutboundPaperclipHeaders. Multi-turn agent loops emit X-Eluvix-Step-Tier (fast-local, code-specialist, heavy-reasoning), partition episodic memory by company and issue (${userId}::pc:${companyId} with +1.5 issueId recall boost), and support /api/v1/evals/run paperclip-org-governance regression suites plus Route Simulator Paperclip controls in /editor.',
          table: {
            headers: ['Header', 'Description'],
            rows: [
              ['X-Paperclip-Context-Ts', 'Epoch millisecond timestamp paired with X-Paperclip-Context-Sig for HMAC-SHA256 replay protection (300s max skew).'],
              ['X-Paperclip-Context-Sig', 'HMAC-SHA256 signature (v1.<ts>.<hex>) authenticating canonical x-paperclip-* context and routing bias headers.'],
              ['X-Eluvix-Correlation-Id', 'Echoes the correlated Paperclip run ID (x-paperclip-run-id) persisted on request_logs.'],
              ['X-Eluvix-Paperclip-Priority', 'Echoes the resolved Paperclip issue priority (critical, high, medium, low).'],
              ['X-Eluvix-Paperclip-Bias', 'Comma-separated Switchyard routing bias tags applied (tier-floor, tier-ceiling, prefer-local, local-only, budget-cascade, key-tier-ceiling, key-cost-ceiling, step:*).'],
              ['X-Eluvix-Step-Tier', 'Resolved intra-heartbeat trajectory step tier (fast-local, code-specialist, heavy-reasoning, frontier-verified) derived from assistant/tool turn history.'],
            ],
          },
        },
        {
          title: 'Governance Webhooks, Auto-Assign Safety Fuse & Retention Rollups',
          body: 'Eluvix emits SSRF-guarded signed webhooks for paperclip.budget_forecast (<3 days runway, deduplicated per company/day), paperclip.tier_escalated (step or failover tier bump), paperclip.hmac_rejected, and paperclip.safety_fuse. In @eluvix/paperclip-plugin, the Auto-Assign Safety Fuse trips from auto to auto-with-approval after repeated task/run failures and exposes eluvix:reset_safety_fuse plus an interactive banner in the plugin UI. SQLite telemetry_daily_rollups preserve long-horizon model/company usage and tamper-evident audit_events across DELETE /api/v1/observability?olderThanDays=N retention pruning.',
        },
      ],
    },
  },
  {
    id: 'local-engines',
    title: 'Local Engines, RamaLama & ComfyUI',
    category: 'Hardware & Platform',
    icon: '🖥️',
    summary: 'Hardware profiles for NVIDIA CUDA, AMD ROCm, RamaLama rootless OCI containers (:8080), and ComfyUI media DAG servers (:8188).',
    content: {
      overview: 'Eluvix orchestrates on-premises hardware across NVIDIA CUDA, AMD ROCm, Apple Metal, and CPU inference engines, including rootless RamaLama OCI containers and ComfyUI generative workflows.',
      subsections: [
        {
          title: 'LiteRT-LM On-Device Inference (litert-lm serve, :9379)',
          body: 'LiteRT-LM is Google\'s on-device inference runtime for .litertlm checkpoints (Gemma 4 E4B/12B/26B-A4B, Qwen4-35B-A3B). Eluvix treats a running litert-lm serve process as a first-class local upstream (type: "litert", litertNode in the Eluvix Visual Node Routing Editor, Command Palette Cmd/Ctrl+K), alongside Ollama and Lemonade: $0.00 cost, local under egressPolicy "local-only" when the endpoint is loopback/LAN (locality follows the endpoint host, like every sibling local engine), chat with SSE streaming plus embeddings through the standard OpenAI-compatible forwarding path, /v1/models discovery and health probing (SSRF-guarded with the loopback/LAN carve-out), and no invented catalog when the server is down. Gemma 3/4 model ids are treated as vision-capable for modality routing. Unlike Lemonade there are no STT/TTS audio presets. The desktop daemon accepts litert upstreams with /api/detect-models parity, and the Billama provider agent can front one (engineType: "litert"). Install with uv tool install litert-lm (or pip install litert-lm; litert-lm-nightly tracks nightly), import a checkpoint into ~/.litert-lm/models/, then run litert-lm serve (default port 9379: GET /v1/models, POST /v1/chat/completions, POST /v1/embeddings).',
          code: {
            language: 'bash',
            content: `# Import a checkpoint (example: Gemma 4 26B-A4B, ~16.8 GB), then serve it
litert-lm import \
  --from-huggingface-repo=litert-community/gemma-4-26B-A4B-it-litert-lm \
  gemma-4-26B-A4B-it-web.litertlm \
  gemma4-26b
litert-lm serve   # OpenAI-compatible API on http://127.0.0.1:9379

# Equivalent upstream entry (or drop a litertNode on the editor canvas):
# {
#   "id": "local-litert", "name": "LiteRT-LM Engine", "type": "litert",
#   "endpoint": "http://127.0.0.1:9379", "priority": 25,
#   "models": ["gemma-4-e4b", "*"], "tier": "tier-1", "costPer1kTokens": 0.0
# }`,
          },
        },
        {
          title: 'RamaLama Rootless OCI Containers (:8080)',
          body: 'Eluvix integrates natively with RamaLama to package and serve GGUF/Safetensor models inside rootless Podman or Docker containers on port 8080. Configure OCI model URIs (ollama://, hf://, oci://), attach OCI --rag artifacts, enforce SELinux container isolation (--selinux=true) and air-gapped inference (--network=none), and export systemd Podman Quadlet .container units directly from the compiler.',
          code: {
            language: 'bash',
            content: `# Serve a model in a rootless, air-gapped SELinux container on port 8080
ramalama serve --port 8080 --network=none --selinux=true ollama://qwen2.5-coder:7b`,
          },
        },
        {
          title: 'ComfyUI (:8188) & Cooperative GPU VRAM Arbiter',
          body: 'Point Eluvix at any local or LAN ComfyUI server on port 8188 to unlock sovereign image, video, and 3D mesh generation through /api/v1/images/generations. When vramArbiter.enabled is true, Eluvix serializes GPU workload transitions via an async mutex—evicting idle Ollama weights (keep_alive: 0) ahead of heavy ComfyUI workflows when zero LLM streams are in-flight, and unloading idle ComfyUI checkpoints (POST /free) before local LLM inference without ever stopping or killing running containers.',
        },
        {
          title: 'Hardware Profiles & Modular Docker Compose',
          body: 'Eluvix provides a split pick-and-choose compose architecture in docker/compose/ allowing individual subsystems to be launched independently:',
          table: {
            headers: ['Subsystem', 'Compose Command', 'Description'],
            rows: [
              ['Core Gateway & UI', 'docker compose --profile core up -d', 'Gateway router, Next.js UI, SQLite telemetry on port 3588'],
              ['Inference Pool (vLLM / SGLang)', 'docker compose --profile core --profile inference up -d', 'High-throughput local vLLM (:8000), SGLang (:30000), and Ollama (:11434)'],
              ['SWE Harnesses', 'docker compose --profile core --profile harnesses up -d', 'TrueForge (:8790), OpenCode (:4096) and Sandbox (:3986) coding agent environments'],
              ['Memory & Knowledge RAG', 'docker compose --profile core --profile memory up -d', 'Graphiti temporal graphs (:8004), LightRAG (:9621), OpenViking (:1933)'],
              ['Full Mesh Stack', 'docker compose --profile core --profile inference --profile harnesses --profile memory up -d', 'Complete production deployment running all engines, harnesses, and memory databases'],
            ],
          },
        },
        {
          title: 'Automated Detection Script',
          body: 'Run the included hardware detection utility to automatically inspect your GPU and apply the correct compose profile (and automatically layer docker/runtime-config/docker-compose.vllm-recipe.yml if a vLLM recipe override is active):',
          code: {
            language: 'bash',
            content: `chmod +x scripts/docker-detect-and-spinup.sh
./scripts/docker-detect-and-spinup.sh`,
          },
        },
        {
          title: 'vLLM Recipes (recipes.vllm.ai) Hardware-Tuned Serving',
          body: 'Select any model from the 567+ recipes.vllm.ai catalog inside the vLLM Engine node or resolve via POST /api/v1/vllm/recipes/resolve (GET /api/v1/vllm/recipes lists models and taxonomy). Eluvix auto-maps detectGpuHardware() to hardware profiles (h100, h200, b200, rtx_4090, rtx_5090, mi300x, apple_64gb, xeon6), extracts min VRAM and quantized model IDs, generates hardened vllm-recipe.sh scripts, and writes docker/runtime-config/docker-compose.vllm-recipe.yml (with build: !reset null, ipc: host, and named volume vllm_hf_cache) so Docker Compose launches the real hardware-tuned vLLM image.',
        },
        {
          title: 'vLLM HBM + NVRAM Offloading (Tiered KV Cache, 64K Page Alignment & Checkpoint Inspector)',
          body: 'Configure vLLM across GPU HBM and host RAM / NVMe / NVRAM / CXL tiers directly inside the vLLM Engine card ("HBM + NVRAM Offload") or via upstream.vllmOffload. Supports native vLLM v0.14+ / V1 TieringOffloadingSpec, CPUOffloadingSpec (including ARM64 64 KiB page-aligned block_size: 64 via SharedOffloadRegion padding efficiency diagnostics), FSOffloadingSpec direct cuFile GPUDirect Storage (gdsBackend: "gds" | "posix"), LMCacheConnectorV1 with generated lmcache_config.yaml, Zero-Copy UVA weight offloading (--cpu-offload-gb), and async layerwise weight prefetching. Operators can also inspect any local Hugging Face checkpoint with zero RAM/VRAM loaded via POST /api/v1/vllm/inspect-checkpoint (reads only the 8-byte safetensors header length + JSON metadata and config.json) to size routed_experts, ple_ngram, and embed_lm_head weights before launching vLLM. Pair with llama.cpp (llamacppNode on :8081) for native GGUF inference with /slots queue telemetry and /props model discovery.',
          code: {
            language: 'bash',
            content: `# Tiered KV Cache Offloading (HBM -> Host RAM /dev/shm -> NVMe Filesystem)
vllm serve <model_name> \\
  --gpu-memory-utilization 0.90 \\
  --kv-transfer-config '{"kv_connector":"OffloadingConnector","kv_role":"kv_both","kv_connector_extra_config":{"spec_name":"TieringOffloadingSpec","cpu_bytes_to_use":34359738368,"eviction_policy":"lru","secondary_tiers":[{"type":"fs","root_dir":"/mnt/nvme/vllm-kv","n_read_threads":16,"n_write_threads":16}]}}'

# Model Weight Offloading (UVA / CXL / NVLink-C2C or Async Layerwise Prefetch)
vllm serve <model_name> --gpu-memory-utilization 0.90 --cpu-offload-gb 32 --cpu-offload-params experts
vllm serve <model_name> --gpu-memory-utilization 0.90 --offload-backend prefetch --offload-group-size 4 --offload-num-in-group 2 --offload-prefetch-step 1`,
          },
        },
      ],
    },
  },
  {
    id: 'cloud-providers',
    title: 'Cloud Providers, Gemini 4 Carbon & Agent CLI',
    category: 'Integration & API',
    icon: '☁️',
    badge: 'GEMINI 4 CARBON',
    summary: 'Direct integrations with Gemini 4 Carbon (1M context), OpenAI, Anthropic, Billama Cloud, Google Antigravity (agy), and Claude Code CLI.',
    content: {
      overview: 'Eluvix connects seamlessly to public cloud foundation models and terminal coding agents—including first-class support for Google Gemini 4 Carbon—as resilient upstreams.',
      subsections: [
        {
          title: 'Gemini 4 Carbon & Antigravity Agent CLI (agy)',
          body: 'Eluvix ships first-class model registry metadata and Switchyard effort-routing for Gemini 4 Carbon (gemini-4-carbon) via the Google Antigravity CLI (agy), featuring a 1,000,000-token context window, 64,000 max output tokens, multimodal vision, and granular thinking effort variants (gemini-4-carbon-low, -medium, -high, -xhigh, and -max).',
        },
        {
          title: 'Supported Cloud Providers',
          body: 'Eluvix also connects directly to OpenAI Direct (GPT-4o, o1, o3-mini), Anthropic Direct (Claude 3.7 Sonnet / 3.5 Haiku), and Billama Cloud.',
        },
      ],
    },
  },
  {
    id: 'configurator',
    title: 'Client Configurator',
    category: 'Integration & API',
    icon: '⚙️',
    summary: 'One-click integration guides and configuration presets for Cursor, Continue, Cline, OpenHands, and OpenAI SDKs.',
    content: {
      overview: 'Use the Client Configurator (at /configurator) to generate pre-formatted configuration files and environment snippets for your favorite AI developer tools.',
      subsections: [
        {
          title: 'Supported Client Targets',
          body: 'Eluvix exports validated configuration blocks for:',
          table: {
            headers: ['Client', 'Config Location', 'Integration Type'],
            rows: [
              ['Cursor', 'Settings > Models > OpenAI API', 'Base URL: https://127.0.0.1:3588/api/v1'],
              ['Continue.dev', '~/.continue/config.json', 'OpenAI-compatible provider block'],
              ['Cline / Roo-Code', 'VSCode Settings > Cline', 'Custom OpenAI Endpoint'],
              ['OpenHands', 'config.toml', 'LLM base_url configuration'],
              ['OpenCode', '~/.config/opencode/opencode.json', 'OpenAI-compatible provider block (see Multica recipe below)'],
              ['Harness²', '.env (HARNESS2_SOLVER_MODEL)', 'OpenCode provider/model eluvix/<model> (see Harness² recipe below)'],
              ['Python OpenAI SDK', 'os.environ["OPENAI_BASE_URL"]', 'export OPENAI_BASE_URL="https://127.0.0.1:3588/api/v1"'],
            ],
          },
        },
        {
          title: 'Admin Scoped API Key & Paperclip Policy Manager (/api/v1/keys)',
          body: 'Use the Scoped Keys tab on /configurator (admin role required) to mint, list, and revoke elx_ API keys with custom scopes, rpm limits, maxDailySpendUsd caps, and Paperclip governance policies (companyIds allowlist, maxTier, maxCostPer1kUsd, and SecretRef hmacSecret bindings). Plaintext keys are shown once on creation and literal hmacSecret values are masked in listings.',
        },
        {
          title: 'OpenCode as a Multica model backend (Eluvix → Multica)',
          body: 'Multica drives agent CLIs on operator machines and never proxies model calls, so Eluvix serves as the model backend by pointing the daemon machine\'s OpenCode provider at Eluvix\'s OpenAI-compatible endpoint. The web gateway (port 3588) is the primary target: mint a chat-scoped elx_ key in the Scoped Keys tab above (set maxDailySpendUsd to cap what Multica runs can spend), then add the provider to ~/.config/opencode/opencode.json on the daemon machine. Use the exact model ids from GET /api/v1/models (or GET /v1/models on the desktop server); the example below uses qwen2.5-coder from the default local Ollama upstream. The desktop server is the alternative target: baseURL http://127.0.0.1:3001/v1 with the per-install chat desktop token from ~/.config/eluvix/desktop-token as the credential (inference + read-only discovery only; admin routes need the admin token in desktop-admin-token — send it as Authorization: Bearer or the x-eluvix-desktop-token header). Eluvix verifies the full path live: streaming SSE with tool_calls, non-streaming JSON, model discovery, and the 401 auth envelope, including SSE synthesis when an upstream answers JSON to a stream:true request. Topology: the Multica server runs in-cluster (VOW Helm install) while the Multica daemon and Eluvix run on the same operator machine, so OpenCode reaches Eluvix over loopback (http://127.0.0.1:3588/api/v1 — plain HTTP on loopback stays plain by design; use https://127.0.0.1:3588/api/v1 with NODE_EXTRA_CA_CERTS="$HOME/.local/share/mkcert/rootCA.pem" only if the tool requires TLS). This integration is built on Multica (https://github.com/multica-ai/multica): Eluvix talks to a separately deployed Multica over its API/CLI and never bundles, vendors, or embeds it.',
          code: {
            language: 'json',
            content: `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "eluvix": {
      "name": "Eluvix",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:3588/api/v1",
        "apiKey": "{env:ELUVIX_API_KEY}"
      },
      "models": {
        "qwen2.5-coder": { "name": "Qwen 2.5 Coder (via Eluvix)" }
      }
    }
  }
}`,
          },
        },
        {
          title: 'Wiring the Eluvix provider into Multica',
          body: 'Put the provider block above in opencode.json on the machine that runs the Multica daemon (usually ~/.config/opencode/opencode.json), and put the elx_ key in the daemon environment as ELUVIX_API_KEY — never in the JSON file or in git. Per-agent delivery uses Multica\'s own env injection: `multica agent create --custom-env-file ./eluvix-env.json` at creation, or `multica agent env set <agent-id> --custom-env-stdin < ./eluvix-env.json` afterwards (it replaces the whole set; keys set to `****` keep their existing value). The model is then referenced as `eluvix/qwen2.5-coder` when creating the agent or picking a model, and Multica\'s picker lists the Eluvix-served models from the runtime catalog. Runs execute on the daemon machine, not in the cluster — the cluster only hosts the Multica server. Verify with `opencode models Eluvix` on the daemon machine, then assign a Multica issue to the agent and watch the run tokens flow through Eluvix routing, cost caps, and observability.',
        },
        {
          title: 'CrewsAIdarr (cai) as a Multica agent (Eluvix → Multica)',
          body: 'cai (CrewsAIdarr, install crewsaidarr==0.1.0) points at Eluvix the same way any OpenAI-compatible client does — no provider config file, just two environment variables delivered per agent through Multica\'s own custom_env injection. This is env delivery only: there is no cai agent type in Multica yet. That is Phase 6 work — a Go Backend driver plus a migration widening the runtime_profile.protocol_family CHECK constraint. A custom runtime profile cannot substitute, because profiles may only be based on a backend Multica already supports. The env file and commands below are ready to use the moment a cai-capable agent exists. Mint a chat-scoped elx_ key in the Scoped Keys tab (same as OpenCode §1 above), one key per agent — caps are enforced per key owner, so agents sharing a userId share one budget. Write eluvix-env.json on the operator machine (mode 0600 — it holds a live key) with exactly OPENAI_API_BASE http://127.0.0.1:3588/api/v1 and OPENAI_API_KEY elx_... . Never put an ambient OPENAI_API_BASE on the daemon — the daemon environment is inherited by every agent it spawns. Never put vendor keys or the Eluvix admin password in custom_env. A repo .env cannot redirect the endpoint either — crewsaidarr blocks repo .env files from setting credential- or endpoint-bearing variables (*_API_KEY, *_API_BASE, *_TOKEN). Deliver with `multica agent create --custom-env-file ./eluvix-env.json` at creation, or `multica agent env set <agent-id> --custom-env-stdin < ./eluvix-env.json` afterwards (it replaces the whole set; keys set to `****` keep their existing value); inspect with `multica agent env get <agent-id>` (values masked unless --show-values). Multica layers custom_env onto the child process environment at spawn; keys the daemon blocklists (MULTICA_*, HOME, PATH, USER, SHELL, TERM, TMPDIR/TMP/TEMP, CODEX_HOME, …) are skipped with a warning. OPENAI_API_BASE and OPENAI_API_KEY are not blocklisted. Secrets are sealed per workspace at rest (agent.custom_env_sealed).',
          code: {
            language: 'json',
            content: `{\n  "OPENAI_API_BASE": "http://127.0.0.1:3588/api/v1",\n  "OPENAI_API_KEY": "elx_..."\n}`,
          },
        },
        {
          title: 'The cai one-shot command and its env rules',
          body: 'The one-shot command the agent runs is `cai --model openai/auto --message "<task>" --yes --no-check-update --no-git --no-auto-commits`. --yes pre-approves file tools only (not shell); --no-auto-commits keeps diffs in the working tree for review instead of committing them; --no-check-update stops the PyPI version check; --no-git runs without a repo when there is none. All four negations are argparse BooleanOptionalAction spellings, verified by parsing (bare defaults are auto-commits/check-update/git on, yes off). The exit code is not a pass/fail signal — a dead gateway retries for ~70 s and still exits 0 — so always check the git diff. Same topology as OpenCode above: the Multica server runs in-cluster while the daemon and Eluvix share the operator machine, so cai reaches Eluvix over loopback http://127.0.0.1:3588/api/v1. See the live-verification runbook in docs/crewsaidarr-client-runbook.md.',
        },
        {
          title: 'Eluvix as a Harness² model backend (Eluvix → Harness²)',
          body: 'Harness² (google-research/harness2, Apache-2.0) is a recursive agent-harness refinement framework: an executor agent runs benchmark tasks (JobBench, LAB, WorkBuddy-Bench) while an improver model proposes, probes, and composes edits to the harness around it, and a judge model grades the results. It is benchmark-shaped research software with no releases or tags; this recipe pins commit 6868817518876de8fd170c6a8354daca273b6191 and was verified against that source tree. Eluvix serves the solver (executor) and improver through Harness²\'s default OpenCode executor, using the same eluvix provider block as the Multica recipe above, so every rollout and improvement call passes through Eluvix routing policy (local Ollama/Lemonade upstreams, cloud providers, or any topology wired in the Eluvix Visual Node Routing Editor), per-key spend caps, and observability. The judge still runs on Vertex AI by default, and WorkBuddy-Bench is excluded: its setup generates Vertex Gemini solver and judge routes and refuses anything else, so an eluvix/... solver cannot run WorkBuddy at the pinned commit. This recipe covers JobBench (jb) and LAB (lab). Install requires Linux, Python 3.12, and uv; model-backed benchmarks also need Node.js 20+, LAB needs Pandoc and Poppler, and the Vertex judge needs the Google Cloud CLI. harness2-demo runs both recursion modes locally with deterministic editors and no model credentials. This integration is built on Harness²: Eluvix serves models to a separately installed Harness² and never bundles, vendors, or embeds it.',
          code: {
            language: 'bash',
            content: `git clone https://github.com/google-research/harness2
cd harness2
git checkout 6868817518876de8fd170c6a8354daca273b6191
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install -e '.[render]'
cp .env.example .env
harness2-demo --output runs/demo --k 2   # credential-free smoke test`,
          },
        },
        {
          title: 'Harness² solver/improver wiring (.env)',
          body: 'Mint a chat-scoped elx_ key with a maxDailySpendUsd cap in the Scoped Keys tab (same as the Multica recipe) — recursion multiplies model calls (k probe rollouts plus improver calls per task), so the cap is the hard bound on run spend. Add the eluvix provider block from the Multica recipe to ~/.config/opencode/opencode.json on the Harness² machine, declaring each model id from GET /api/v1/models you intend to reference, and export ELUVIX_API_KEY in the shell that launches Harness² (never in the JSON file or git). Harness² launches its own pinned OpenCode checkout from source through Bun, writes only per-workspace opencode.json files (agent steps, LAB tool gate), and does not override XDG_CONFIG_HOME, so the global OpenCode config supplies the provider. ELUVIX_API_KEY is not on Harness²\'s SCRUB_ENV denylist, so it reaches the executor and improver processes — which is why the key must be chat-scoped, capped, and revocable. Solver and improver use OpenCode provider/model syntax; the judge is a bare model ID and the adapter supplies the Vertex prefix. Authenticate the judge with gcloud auth application-default login; shell variables take precedence over .env. A Vertex project is required for the judge, not for eluvix/... solver/improver models. Then: harness2-setup lab, harness2-check --bench lab (validates config without calling a model, but does not test model availability), harness2 --bench lab --k 1 --mode parallel --only-domains antitrust-competition --max-tasks 1, and harness2-judge / harness2-report with the same benchmark, executor, subset, --k, --mode, and seed. Use a fresh HARNESS2_RUNS_DIR when changing models or task selection.',
          code: {
            language: 'bash',
            content: `# .env — solver and improver via Eluvix (OpenCode provider/model syntax)
HARNESS2_SOLVER_MODEL=eluvix/qwen2.5-coder
HARNESS2_IMPROVER_MODEL=eluvix/qwen2.5-coder   # optional; empty = solver

# Judge stays on Vertex AI: bare model ID + project, gcloud ADC auth
HARNESS2_JUDGE_MODEL=gemini-<your-judge-model-id>
GOOGLE_CLOUD_PROJECT=<your-vertex-project>
GOOGLE_CLOUD_LOCATION=global`,
          },
        },
        {
          title: 'Harness² judge, Codex executor & security posture',
          body: 'Judge: LAB prefixes claude/gemini judge ids with vertex/ and grades on Vertex AI via ADC; Harness² exposes no judge base-URL override for LAB. JobBench passes its judge an --api-base and JUDGE_API_KEY defaulting to the Vertex OpenAI-compatible endpoint; HARNESS2_JUDGE_BASE_URL and HARNESS2_JUDGE_API_KEY override them (a non-Gemini judge requires both), but pointing that override at Eluvix is untested — the judge script is upstream JobBench code outside the verified tree — so Eluvix-as-judge is an experiment, not a supported path. WorkBuddy setup requires a google-vertex/gemini executor and gemini judge. Codex executor (--substrate cx on setup/check/run/judge/report) connects to a Responses API endpoint: upstream harness2-bridge provides one via LiteLLM for Vertex Gemini, and Eluvix serves POST /api/v1/responses (GET/DELETE /api/v1/responses/:id; desktop /v1/responses), so HARNESS2_CODEX_BASE_URL=http://127.0.0.1:3588/api/v1 with HARNESS2_CODEX_API_KEY=elx_... and HARNESS2_CODEX_MODEL=<bare Eluvix model id> points Codex at Eluvix; rerun harness2-setup <bench> --substrate cx after changing endpoint or model (recorded in dependencies/codex/home/config.toml). The Eluvix Responses adapter supports instructions, function tools with function_call/function_call_output round-trips, reasoning.effort, streaming SSE, previous_response_id chains, and store:false; custom/freeform tool definitions are dropped and reasoning items are not round-tripped. Security: executor network access is unrestricted upstream (benchmarks and rubrics are public — restrict egress at the network level after setup, e.g. block huggingface.co, hf.co, github.com, raw.githubusercontent.com), Codex runs with its sandbox disabled (--dangerously-bypass-approvals-and-sandbox), and SCRUB_ENV strips judge/bridge/Codex keys and common provider/cloud/host tokens from spawned agents while unlisted variables (including ELUVIX_API_KEY) pass through to the agent shell. Run Harness² in an isolated workspace, VM, or dedicated user. Verification status: verified against the Harness² source at the pinned commit and the Eluvix routes referenced; a live Harness² dispatch through Eluvix was proven 2026-12-22 (OpenCode executor + improver, local Ollama model); the Codex executor path was proven live 2026-12-23 (codex-cli 0.144.6 against the gateway Responses API, local Ollama model, full recursion, HTTP 200; tool calls and output/answer.md extraction remain unproven at 4B). Operational notes: client-origin dispatch key (harness-origin trips the loop guard), raised switchyard TTFT timeout for CPU inference, OLLAMA_CONTEXT_LENGTH=16384 for OpenCode prompt size.',
        },
      ],
    },
  },
  {
    id: 'provider',
    title: 'Sell GPU Time (Compute Provider)',
    category: 'Hardware & Platform',
    icon: '⚡',
    summary: 'Monetize idle GPU compute by serving inference requests on the Billama decentralized network.',
    content: {
      overview: 'Transform your workstation or server rack into an earning compute node when your hardware is idle.',
      subsections: [
        {
          title: 'Worker Node Configuration',
          body: 'In the Provider Portal (/provider), configure your worker authorization token, floor pricing per 1K tokens, and thermal ceiling limits. When your local machine is not in active use, the background daemon processes encrypted inference jobs from the network.',
        },
      ],
    },
  },
  {
    id: 'observability',
    title: 'Observability, Prometheus & Spend Guardrails',
    category: 'Hardware & Platform',
    icon: '📊',
    badge: 'PROMETHEUS',
    summary: 'Monitor token throughput, TTFT/ITL percentiles, 24h rolling cloud spend caps, and scrape native Prometheus 0.0.4 metrics via /api/v1/metrics.',
    content: {
      overview: 'Inspect real-time metrics, 24-hour cloud budget burn, audit logs, and cost efficiency in the Observability Dashboard (/observability) or export live counters to Prometheus and Grafana.',
      subsections: [
        {
          title: 'Key Metrics, 24h Cloud Spend Meter & Daily Retention Rollups',
          body: 'The dashboard computes real-time statistics including total requests, p50/p99 TTFT and ITL latency percentiles, token consumption by upstream, KV-cache bytes transferred, local sovereign cost savings, dailyRollups summaries from SQLite telemetry_daily_rollups, and a live 24h Cloud Spend Meter showing rolling spend against Switchyard maxDailySpendUsd. Admin callers can prune aged raw logs via DELETE /api/v1/observability?olderThanDays=30 while preserving dailyRollups and tamper-evident audit_events.',
        },
        {
          title: 'Native Prometheus Scrape Endpoint (/api/v1/metrics)',
          body: 'Eluvix exposes a standards-compliant Prometheus text exposition endpoint (text/plain; version=0.0.4) at GET /api/v1/metrics supporting Bearer elx_ Named API Key authentication. Aggregates and rolling spend are scoped to the caller\'s userId; only admin callers see global aggregates. Non-admin observability callers see upstream id, name, type, status, latency, and modelsCount only — no endpoints or model lists. Use the "Copy Prometheus Config" button in /observability to generate a ready-to-paste prometheus.yml scrape job.',
          code: {
            language: 'yaml',
            content: `scrape_configs:
  - job_name: 'eluvix-gateway'
    metrics_path: '/api/v1/metrics'
    scheme: 'https'
    tls_config:
      insecure_skip_verify: true
    authorization:
      type: Bearer
      credentials: '<YOUR_ELX_API_KEY>'
    static_configs:
      - targets: ['127.0.0.1:3588']`,
          },
        },
        {
          title: 'Telemetry Exporters',
          body: 'Export telemetry data to industry-standard monitoring systems:',
          table: {
            headers: ['Exporter', 'Protocol', 'Target'],
            rows: [
              ['Embedded SQLite', 'Native node:sqlite', 'Local persistent audit file (~/.local/share/eluvix/eluvix.db)'],
              ['Prometheus', 'GET /api/v1/metrics (0.0.4)', 'Counters & gauges for requests, tokens, TTFT/ITL, 24h spend, circuit breakers, eluvix_vram_evictions_total, eluvix_vram_active_workloads, eluvix_host_shmem_mib, eluvix_host_mem_available_mib, and eluvix_gpu_power_watts'],
              ['OpenTelemetry', 'OTLP/gRPC', 'Compatible with Datadog, Jaeger, Grafana Tempo'],
              ['Langfuse', 'HTTP REST', 'Prompt tracing and LLM lifecycle evaluation'],
            ],
          },
        },
      ],
    },
  },
  {
    id: 'desktop',
    title: 'Desktop Application',
    category: 'Hardware & Platform',
    icon: '💻',
    summary: 'Electron shell wrapper with native system tray daemon, full gateway parity (RamaLama, ComfyUI, Route Explain), GPU monitoring, and SSRF protection.',
    content: {
      overview: 'The desktop edition of Eluvix (in apps/desktop) packages the entire router server and dashboard into a native cross-platform application for Linux, macOS, and Windows.',
      subsections: [
        {
          title: 'Native Features & Full Wire-Protocol Parity',
          body: 'The desktop daemon includes a native system tray icon with quick actions, GPU VRAM temperature gauges, automated OS boot launch, and full DesktopRouterServer parity across /v1/chat/completions, /v1/messages, /v1/responses, /v1/embeddings, /v1/audio/transcriptions, /v1/audio/speech, /v1/images/generations, /v1/mcp, /v1/evals/run, /v1/export (?format=chat|sft|dpo), /v1/distillation/vote, /v1/route-explain, /v1/observability (with dailyRollups and ?olderThanDays= pruning), /v1/vllm/inspect-checkpoint (admin-only zero-VRAM safetensors header inspector), /v1/keys, /v1/paperclip/health, llama.cpp (:8081) upstream support, full Paperclip companyIds/ceilings/hops enforcement, and unified cloud-metadata SSRF protection.',
        },
        {
          title: 'Split Desktop Tokens (chat vs admin)',
          body: 'The desktop server mints two per-install 0600 tokens in ~/.config/eluvix/: desktop-token is the chat token — inference plus read-only discovery only (health, model list, chat completions, embeddings, audio, images, rerank, route-explain, messages, responses, and read-only Paperclip discovery); desktop-admin-token is required for config, provider, keys, export, webhooks, MCP, evals, and every other route, and works everywhere. A chat token presented to an admin route gets 403 ("The chat token cannot access admin routes. Use the admin token."), and unknown routes fail closed as admin-only. Provider status and config responses redact secrets (node_token_configured: true instead of the value); the settings UI leaves the token field blank with a "leave blank to keep" placeholder and omits an empty token on save, so redaction can never wipe the stored token. POST /api/config schema-validates upstreams ([null] is rejected with 400) and deep-merges nested sections. Chat export honors limit (default 1000, max 5000). Malformed request JSON is 400 at every body-parse site, and failed chat calls are written to the request log. The desktop window runs sandboxed (sandbox: true) with connect-src allowing https://127.0.0.1:* and https://localhost:*.',
        },
        {
          title: 'Building the macOS App Locally',
          body: 'CI only builds the macOS leg on version tags and release dispatches (GitHub hosted macOS runners intermittently fail to be acquired, cancelling the job with zero steps run), so local builds are the PR-time path. Prerequisites: macOS (Apple Silicon or Intel), Xcode Command Line Tools (xcode-select --install; electron-builder rebuilds native dependencies such as better-sqlite3 for Electron), Node.js 22.24.0 (pinned in .nvmrc; engines >=22), and pnpm 11.24.0 (pinned in packageManager; corepack enable picks it up). Build: git clone https://github.com/Eluvixos/router.git && cd router && pnpm install --frozen-lockfile, then pnpm --filter @eluvixos/router-core build (the desktop app consumes its dist/), then CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @eluvix/desktop run dist:mac. Outputs land in apps/desktop/release/ named Eluvix-<version>-mac-<arch>.<ext>: .dmg and .zip, each for arm64 (Apple Silicon) and x64 (Intel); both architectures are always built, there is no per-arch script. To iterate without packaging: pnpm --filter @eluvix/desktop build && pnpm --filter @eluvix/desktop start. Unsigned-build caveats: no Apple Developer ID is provisioned yet, so identity: null in apps/desktop/electron-builder.yml makes every macOS build unsigned (hardened runtime and Gatekeeper assessment already enabled, ready to sign later); CSC_IDENTITY_AUTO_DISCOVERY=false is the same setting CI uses and stops electron-builder hunting for a keychain identity. Gatekeeper refuses a downloaded copy on first launch — right-click the app and choose Open, or clear quarantine with xattr -dr com.apple.quarantine /Applications/Eluvix.app. There is no notarization and no auto-update (electron-updater is not wired); updates ship as new release artifacts with minisign-signed SHA256SUMS.txt as the verification channel. Signing/notarization needs operator-provisioned Developer ID + notarization credentials, after which identity is set in electron-builder.yml and the CI macOS leg produces signed builds.',
        },
      ],
    },
  },
  {
    id: 'disaggregated-serving',
    title: 'Disaggregated Serving & RDMA Fabrics',
    category: 'Hardware & Platform',
    icon: '🌐',
    badge: 'RDMA / RoCEv2',
    summary: 'Disaggregate compute-bound Prefill and memory-bound Decode across RoCEv2/InfiniBand fabrics using vLLM NIXL and SGLang Mooncake connectors.',
    content: {
      overview: 'Modern LLM inference exhibits two fundamentally distinct operational regimes: the prompt Prefill phase is compute-bound (operating at thousands of FLOPs/Byte), while the auto-regressive Decode phase is memory-bandwidth bound (operating at 16–32 FLOPs/Byte). In traditional colocated serving, long prompts saturate Tensor Cores and stall interactive token generation for all concurrent users (the "time-to-first-token bubble"). Eluvix disaggregates Prefill and Decode onto dedicated hardware nodes interconnected by ultra-low-latency GPUDirect RDMA / RoCEv2 fabrics.',
      subsections: [
        {
          title: 'The Roofline Model: Compute-Bound vs. Memory-Bound',
          body: 'On an NVIDIA H100 SXM5 GPU (989.4 TFLOPS dense FP8, 3.35 TB/s HBM3), the Roofline operational ridge point occurs at 295.3 FLOPs/Byte. During Decode, memory arithmetic intensity is restricted by loading model weights once per token generated (~16–32 FLOPs/Byte), severely underutilizing Tensor Cores. During Prefill with prompt lengths >1,024 tokens, arithmetic intensity surges above 2,048 FLOPs/Byte, fully saturating the compute pipeline. Separating these phases prevents batch-stragglers and TTFT head-of-line blocking.',
          table: {
            headers: ['Phase', 'Bottleneck', 'Arithmetic Intensity', 'Optimal Node Topology'],
            rows: [
              ['Prefill (Prompt Processing)', 'Compute (Tensor Cores)', '>2,048 FLOPs/Byte', 'High Tensor Parallelism (TP4/TP8), FP8 Matrix Units'],
              ['Decode (Token Generation)', 'Memory Bandwidth (HBM)', '16–32 FLOPs/Byte', 'High Pipeline Parallelism (PP) or Tensor Parallelism (TP2/TP4), Low Batch Size'],
            ],
          },
        },
        {
          title: 'KV-Cache Footprints: GQA vs. DeepSeek MLA',
          body: 'To enable seamless KV-cache transfer from Prefill to Decode workers, KV footprint must be minimized. Standard Grouped-Query Attention (GQA-8, e.g. Llama-3.3-70B) requires 160 KiB/token in FP8 (320 KiB in BF16). DeepSeek Multi-Head Latent Attention (MLA) uses low-rank latent compression (512-dim latent + 64-dim decoupled RoPE), shrinking the KV cache to 34.3 KiB/token (4.66x smaller), dramatically accelerating wire transfer across RDMA links.',
          table: {
            headers: ['Architecture', 'KV Dimension / Token', 'FP8 Cache Size (4k tokens)', 'Wire Transfer Time (400GbE)'],
            rows: [
              ['Llama-3.3-70B (GQA-8)', '163,840 bytes/tok', '625.0 MB', '12.5 ms'],
              ['DeepSeek-V3 / R1 (MLA)', '35,136 bytes/tok', '134.0 MB', '2.68 ms'],
              ['Llama-3.1-8B (GQA-8)', '65,536 bytes/tok', '250.0 MB', '5.0 ms'],
            ],
          },
        },
        {
          title: 'Pipelined KV-Transfer with vLLM NIXL and SGLang Mooncake',
          body: 'Rather than waiting for the entire prompt prefill to complete before initiating network transmission, Eluvix leverages layer-by-layer GPUDirect RDMA pipelining. As each transformer layer finishes computation on the Prefill node, its KV tensors are immediately written over RDMA into the target Decode node GPU memory. This overlaps 96%–98% of the transfer time with compute, exposing less than 1–2ms of network overhead to the client.',
          code: {
            language: 'bash',
            content: `# Launch vLLM Prefill Node with NIXL Connector
vllm serve meta-llama/Llama-3.3-70B-Instruct \
  --kv-transfer-config '{"kv_connector":"NixlConnector","kv_role":"kv_producer","kv_buffer_device":"mlx5_0"}' \
  --tensor-parallel-size 4 --port 8000

# Launch vLLM Decode Node with NIXL Connector
vllm serve meta-llama/Llama-3.3-70B-Instruct \
  --kv-transfer-config '{"kv_connector":"NixlConnector","kv_role":"kv_consumer","kv_buffer_device":"mlx5_0"}' \
  --tensor-parallel-size 4 --port 8001`,
          },
        },
        {
          title: 'Switchyard Prefill-Isolation & Prefix Affinity',
          body: 'Switchyard automatically detects request token volume: prompts exceeding prefillIsolationThresholdTokens (default 1,024) are steered to dedicated Prefill nodes or disaggregated clusters. Prompts sharing common system prefixes are hashed (SHA-256) and routed with affinity to the specific worker retaining the warm KV cache in GPU memory, maximizing RadixAttention and chunked prefill hit rates.',
          note: 'Prefix affinity entries are held in an in-memory LRU cache with a 30-minute time-to-live (TTL).',
        },
        {
          title: 'TTFT vs. ITL Telemetry and Goodput SLAs',
          body: 'Traditional gateways measure only end-to-end request duration. Eluvix instruments Server-Sent Events (SSE) streaming chunks to isolate Time to First Token (TTFT, prefill phase) from Inter-Token Latency (ITL, decode phase). Every response emits x-eluvix-ttft-ms, x-eluvix-itl-ms, and x-eluvix-kv-cache-kb headers, allowing observability dashboards to track SLA Goodput (percentage of requests meeting both TTFT and ITL SLOs).',
        },
      ],
    },
  },
  {
    id: 'confidential-computing-tee',
    title: 'Zero-Trust Confidential Silicon (TEE)',
    category: 'Security & Privacy',
    icon: '🔐',
    badge: 'SEV-SNP / TDX / H100 CC',
    summary: 'Hardware-enforced CPU & GPU Trusted Execution Environments (AMD SEV-SNP, Intel TDX, NVIDIA H100 CC-On & Blackwell B200 TEE-I/O) with IETF RATS Dual-Attestation.',
    content: {
      overview: 'Eluvix integrates hardware-rooted Confidential Computing across CPU Trusted Execution Environments (AMD SEV-SNP and Intel TDX) and GPU Trusted Execution Environments (NVIDIA Hopper H100 CC-On/PPCIE and Blackwell B200 TEE-I/O). This removes the host hypervisor (KVM/QEMU), cloud provider root administrator, and physical PCIe bus from the Trusted Computing Base (TCB), protecting both proprietary 70B+ model weights and sensitive user prompts in flight and in memory.',
      subsections: [
        {
          title: 'Silicon Threat Mitigations: RMP, S-EPT, Restricted Injection & GSP Firewall',
          body: 'Standard memory encryption (such as first-gen AMD SEV-ES) encrypts DRAM against physical cold-boot attacks but leaves guest page tables and interrupt vectors exposed to a malicious hypervisor. Eluvix verifies four critical silicon primitives before routing confidential traffic:',
          table: {
            headers: ['Attack Vector', 'Hypervisor / Hardware Exploit', 'Silicon Defense Verified by Eluvix'],
            rows: [
              ['Physical DRAM Snoop', 'Host /dev/mem dump or DDR5 bus interposer', 'AES-128/256 inline memory engines (AMD ASP / Intel MKTME) + 28-bit SHA-3 ECC MACs'],
              ['NPT / EPT Page Remapping', 'Hypervisor maps two GPAs to same SPA or replays ciphertext pages', 'AMD Reverse Map Table (RMP) + PVALIDATE / Intel Secure EPT (S-EPT) inside CPU SEAM'],
              ['#VC / #VE Interrupt Injection', 'WeSee / Ahoi attacks inject forged #VC (vector 29) or #VE (vector 20) to leak CPU registers', 'AMD Restricted Injection (#HV, vector 28) / Intel SEPT_VE_DISABLE'],
              ['Host BAR1 GPU VRAM Snooping', 'Host root reads model weights or KV cache via PCIe BAR0/BAR1', 'NVIDIA GSP MMU hardware firewall locks BAR0/BAR1 (returns 0xFFFFFFFF to host) + SPDM AES-GCM-256 DMA'],
            ],
          },
        },
        {
          title: 'Hopper H100 (SWIOTLB Bounce Buffers) vs. Blackwell B200 (TEE-I/O Inline IDE)',
          body: 'In NVIDIA Hopper H100 CC-On mode, every Host-to-Device (H2D) PCIe transfer must pass through a guest Software I/O Translation Lookaside Buffer (SWIOTLB), where the CPU and GPU Copy Engine (CE) encrypt/decrypt DMA payloads using AES-GCM-256 (~8.64 GB/s effective bandwidth, ~8.1s cold load for 70GB weights, -5.5% single-GPU decode overhead). NVIDIA Blackwell B200 TEE-I/O eliminates bounce buffers using hardware PCIe Gen6 Integrity & Data Encryption (IDE), TDISP, and inline encrypted 5th-Gen NVLink (1.8 TB/s), achieving 24.2 GB/s H2D bandwidth (2.9s cold load), -1.1% single-GPU overhead, and 98.6% 8-GPU AllReduce efficiency.',
          table: {
            headers: ['Architecture', 'PCIe DMA Encryption', 'Effective H2D BW', '70GB Cold Weight Load', 'Single-GPU Decode', '8x GPU AllReduce'],
            rows: [
              ['AMD SEV-SNP + H100 (CC-On)', 'SWIOTLB Bounce + CE AES-GCM-256', '8.64 GB/s', '8.1 s', '121.4 tok/s (-5.5%)', '81.4% efficiency'],
              ['Intel TDX + B200 (TEE-I/O)', 'PCIe Gen6 IDE + TDISP + Inline NVLink', '24.20 GB/s', '2.9 s', '127.1 tok/s (-1.1%)', '98.6% efficiency'],
            ],
          },
        },
        {
          title: 'IETF RATS Dual-Attestation & Encrypted RAM Weight Unsealing',
          body: 'Before releasing the 256-bit AES-GCM Model Weight Decryption Key (DEK) from the Trustee Key Broker Service (KBS), the enclave executes a dual-attestation handshake. It binds a fresh KBS nonce and ephemeral public key into the 512-bit CPU REPORT_DATA field (SHA512(nonce || ephemeral_pubkey)) at VMPL 0, collects the ECDSA P-384 signed SPDM 1.2 GPU measurement report, and verifies both against AMD VCEK / Intel PCS and NVIDIA Reference Integrity Manifests (RIM). Once verified, model weights are unsealed directly into an encrypted RAM-backed tmpfs mount (/mnt/enclave-weights) so plaintext weights never touch host disk.',
          code: {
            language: 'bash',
            content: `# Enforce fail-closed Dual-Attestation on a chat completion request
curl https://127.0.0.1:3588/api/v1/chat/completions \\
  -H "Authorization: Bearer $ELUVIX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "x-eluvix-confidential: require-dual-attestation" \\
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Process confidential genomic sequence..."}]
  }'`,
          },
          note: 'When confidentialPolicy is set to require-tee or require-dual-attestation, Eluvix fails closed with HTTP 503 (confidential_enclave_unavailable) if no hardware-attested enclave upstream is healthy.',
        },
      ],
    },
  },
  {
    id: 'nvfp4-microscaling-quantization',
    title: 'Sub-4-Bit Microscaling (NVFP4 / MXFP4 & Hadamard)',
    category: 'Orchestration & Routing',
    icon: '🧮',
    badge: 'NVFP4 / MXFP4 / QuaRot',
    summary: 'Lossless W4A4 LLM inference using OCP MXFP4, NVIDIA Blackwell NVFP4 (E2M1) two-level microscaling, and Walsh-Hadamard outlier rotation (QuaRot / SpinQuant / SVDQuant).',
    content: {
      overview: 'When dropping from 8-bit (FP8 E4M3) to 4-bit (W4A4) Tensor Core execution, standard integer quantization (INT4-AWQ / GPTQ) hits a severe accuracy wall on reasoning models due to Emergent Activation Outliers (50x-100x channel spikes after SiLU_and_Mul preceding down_proj). Eluvix integrates hardware-accelerated OCP MXFP4 and NVIDIA Blackwell NVFP4 (E2M1) microscaling paired with orthogonal Walsh-Hadamard outlier rotation (QuaRot / SpinQuant) and Quantization-Aware Switchyard routing.',
      subsections: [
        {
          title: 'OCP MXFP4 vs. NVIDIA Blackwell NVFP4 (E2M1) Two-Level Microscaling',
          body: 'Both OCP MXFP4 and NVIDIA NVFP4 standardize on E2M1 (1 sign bit, 2 exponent bits, 1 mantissa bit, bias b=1), wasting zero bit patterns on Inf/NaN so all 16 bit patterns represent exact magnitudes (±0.0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0). Standard OCP MXFP4 shares an 8-bit power-of-2 E8M0 scale across 32 elements (4.25 bits/weight), which suffers from a "sawtooth" quantization error whenever a block maximum slightly exceeds 6.0 * 2^k. NVIDIA Blackwell NVFP4 solves this with a 16-element micro-block, a fractional FP8 E4M3 Level-1 scale (3 mantissa bits), and a per-tensor FP32 Level-2 global scale (4.50 bits/weight), cutting quantization MSE by ~2.4x inside the SM100 tcgen05.mma.kind::mxf4nvf4 instruction (20 PFLOPS dense).',
          table: {
            headers: ['Specification', 'INT4-AWQ (W4A16)', 'OCP MXFP4 (Standard)', 'NVIDIA NVFP4 (Blackwell SM100)'],
            rows: [
              ['Element Format', '4-bit Signed Int ([-8..7])', 'E2M1 (1s, 2e, 1m)', 'E2M1 (1s, 2e, 1m)'],
              ['Micro-Block Size (k)', '128 elements', '32 elements', '16 elements'],
              ['Level-1 Block Scale', 'FP16 (16-bit)', 'E8M0 (8-bit power-of-2)', 'FP8 E4M3 (8-bit fractional)'],
              ['Level-2 Global Scale', 'None', 'None', 'Per-Tensor FP32 (S_tensor)'],
              ['Effective Bits / Weight', '4.125 bits', '4.25 bits', '4.50 bits (39.4 GB for 70B)'],
              ['Hardware PTX Instruction', 'Dequantizes to FP16', 'tcgen05.mma.kind::mxf4', 'tcgen05.mma.kind::mxf4nvf4 (20 PFLOPS)'],
            ],
          },
        },
        {
          title: 'Walsh-Hadamard Outlier Rotation (R1..R4) & SVDQuant',
          body: 'By exploiting orthogonal invariance (Y = X * W^T = (X * Q)(W * Q)^T where Q * Q^T = I), QuaRot and SpinQuant apply Fast Walsh-Hadamard Transforms (FWHT) across four strategic transformer boundaries: R1 (offline residual stream rotation via RMSNorm invariance), R2 (offline per-head Value/Output H_128 folding), R3 (online post-RoPE Query/Key rotation for 4-bit KV cache), and R4 (online fused O(d log2 d) FWHT in the SiLU_and_Mul epilogue before down_proj). Across d=8,192 channels, a 120.0 outlier spike is damped by sqrt(8192) ≈ 90.5x in <8 microseconds, recovering 99.6% of BF16 MATH-500 reasoning accuracy at 3.42x throughput.',
          table: {
            headers: ['Precision Format (Llama-3.3-70B)', 'Weight RAM', 'MMLU-Pro', 'MATH-500 (Reasoning)', 'LiveCodeBench', 'Relative Throughput'],
            rows: [
              ['BF16 (Baseline)', '140.0 GB (TP=2+)', '68.9%', '76.4%', '54.2%', '1.00x'],
              ['FP8 (W8A8 E4M3)', '70.0 GB', '68.7%', '76.1%', '54.0%', '1.85x'],
              ['Weight-Only INT4-AWQ (W4A16)', '36.2 GB', '67.1%', '71.2% (-5.2%)', '50.8%', '2.10x (BW Only)'],
              ['Naive OCP MXFP4 (No Rotation)', '37.2 GB', '66.4%', '68.9% (-7.5%)', '49.1%', '3.35x'],
              ['NVIDIA NVFP4 + Hadamard (W4A4)', '39.4 GB (Single GPU TP=1)', '68.6%', '76.1% (99.6% Rec)', '53.9%', '3.42x (Compute + BW)'],
            ],
          },
        },
        {
          title: 'Quantization-Aware Switchyard Routing & Telemetry Headers',
          body: 'When Switchyard is configured with quantizationPolicy: "lossless-reasoning" (or per-request via the x-eluvix-quantization header), Eluvix blocks naive/unrotated 4-bit upstreams (INT4-AWQ, INT4-GPTQ, or unrotated MXFP4) from serving complex reasoning and coding prompts, routing exclusively to NVFP4+Hadamard, FP8 E4M3, or BF16 workers.',
          code: {
            language: 'bash',
            content: `# Route a math/reasoning prompt with lossless quantization enforcement
curl https://127.0.0.1:3588/api/v1/chat/completions \\
  -H "Authorization: Bearer $ELUVIX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "x-eluvix-quantization: lossless-reasoning" \\
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Prove that every orthogonal Walsh-Hadamard matrix preserves the L2 norm..."}]
  }'`,
          },
          note: 'Responses from quantized upstreams include x-eluvix-quantization-format, x-eluvix-outlier-rotation, and x-eluvix-tensor-core-ptx telemetry headers.',
        },
      ],
    },
  },
  {
    id: 'clos-fabric-bgp-evpn-srv6-dlb',
    title: 'Rail-Optimized Clos Fabrics (BGP EVPN, SRv6 uSID & DLB)',
    category: 'Orchestration & Routing',
    icon: '🕸️',
    badge: '400G/800G RoCEv2',
    summary: 'Eliminate ECMP hash polarization (44.6% utilization) under NCCL AllReduce & MoE AllToAll using 8-Rail Clos + NCCL PxN, RFC 8950 BGP Unnumbered, SRv6 uSID, and Switch DLB with ConnectX-7/8 OOO-DDP.',
    content: {
      overview: 'Standard cloud Leaf-Spine (Clos) networks using static 5-tuple ECMP hashing buckle under AI GPU collective traffic because synchronized 400G/800G RoCEv2 Queue Pairs ("elephant flows") collide on Spine uplinks in 99.76% of iterations (K=8, M=8). Eluvix models and orchestrates Rail-Optimized Plane-Separated Clos topologies, NCCL PxN intra-node NVSwitch proxying, RFC 8950 BGP Unnumbered + EVPN underlays, 128-bit SRv6 Micro-SID (uSID) deterministic Spine pinning, and Switch Dynamic Load Balancing (DLB) with ConnectX-7/8 Out-of-Order Direct Data Placement (OOO-DDP).',
      subsections: [
        {
          title: 'Balls-into-Bins ECMP Hash Polarization vs. 8-Rail Clos + NCCL PxN',
          body: 'When M = 8 GPU NICs inject synchronized line-rate RoCEv2 flows into a Leaf switch with K = 8 Spine uplinks under static 5-tuple ECMP, the zero-collision probability is P(zero collision) = 8! / 8^8 ≈ 0.24% (a 99.76% collision rate) and E[Idle Uplinks] = (7/8)^8 ≈ 34.36%, collapsing effective AllReduce bus bandwidth to 44.6%. A Rail-Optimized topology wires NIC i of every node into Rail i Leaf Switch so same-rank AllReduce completes in a single ~380ns cut-through hop without touching the Spine, while NCCL PxN (NCCL_PXN_DISABLE=0) proxies cross-rail traffic over the intra-node 900 GB/s NVSwitch domain before entering the target Rail Leaf.',
          table: {
            headers: ['Network Fabric Architecture (256x H100, 400GbE)', 'AllReduce BusBW', 'AllToAll (MoE) BusBW', 'Effective Link Util', 'PFC Pause Storms / Step'],
            rows: [
              ['Standard ToR + Static 5-Tuple ECMP (1 QP)', '214 GB/s', '168 GB/s', '44.6%', 'Frequent (Tail stalls)'],
              ['Rail-Optimized Clos + PxN + Static ECMP (4 QPs)', '458 GB/s', '312 GB/s', '82.1%', 'Rare (Only cross-pod AllToAll)'],
              ['Rail-Optimized + SRv6 uSID Explicit Spine Pinning', '466 GB/s', '438 GB/s', '94.8%', '0 (Zero Collisions)'],
              ['Rail-Optimized + DLB Packet Spraying (OOO-DDP)', '469 GB/s', '452 GB/s', '97.8% (Line Rate!)', '0 (Zero Collisions)'],
            ],
          },
        },
        {
          title: '128-Bit SRv6 Micro-SIDs (uSID, RFC 8986) & Switch DLB + ConnectX-7/8 OOO-DDP',
          body: 'To steer cross-pod traffic deterministically without a 40+ byte SRH extension header, SRv6 uSID packs six 16-bit micro-instructions directly into the 128-bit IPv6 Destination Address (e.g., fcbb:bb00:0202:0104:0040:: for Block fcbb:bb00 -> Spine 0202 -> Egress Leaf 0104 -> VRF DT4 0040). The Spine ASIC executes an 8-nanosecond 16-bit left shift (End.uN). For dynamic Mixture-of-Experts (MoE) AllToAll bursts, Tomahawk 5 / Spectrum-4 Dynamic Load Balancing (DLB) sprays individual packets across all spines while ConnectX-7/8 SuperNICs perform hardware Out-of-Order Direct Data Placement (OOO-DDP, OO_RECV_WR_EN=1) via an on-NIC sliding PSN bitmap window directly into GPU HBM3e.',
          code: {
            language: 'bash',
            content: `# Route a distributed MoE / long-context request requiring a collision-free Rail-Optimized fabric
curl https://127.0.0.1:3588/api/v1/chat/completions \\
  -H "Authorization: Bearer $ELUVIX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "x-eluvix-fabric: require-collision-free-fabric" \\
  -d '{
    "model": "deepseek-ai/DeepSeek-V3",
    "messages": [{"role": "user", "content": "Analyze cross-pod AllToAll MoE dispatch latency..."}]
  }'`,
          },
          note: 'Responses from fabric-configured upstreams emit x-eluvix-fabric-topology, x-eluvix-rdma-transport, and x-eluvix-srv6-usid-carrier telemetry headers.',
        },
      ],
    },
  },
  {
    id: 'secretary-mode',
    title: 'Secretary Mode 2.0',
    category: 'Agent Ecosystem',
    icon: '🗓️',
    badge: 'NEW',
    summary: 'Voice-first executive briefings (?peek=1, ?tz=, ?format=audio), automatic scope-gated in-chat tool loop, recurring/snoozed reminders, SSRF-guarded bidirectional CalDAV & .ics sync, idempotent scheduler, and tap-to-approve queue.',
    content: {
      overview: 'Secretary Mode 2.0 turns Eluvix into a voice-first executive assistant accessible via the /secretary console, the SecretaryPersonaNode in the Eluvix Visual Node Routing Editor (/editor), Configurator key presets (/configurator), REST API (/api/v1/*), Desktop daemon (/v1/*), and 4 MCP tools plus eluvix://briefing/latest.',
      subsections: [
        {
          title: 'Key Scopes & Presets',
          body: 'Dynamic scope validation (isValidApiKeyScope) supports persona:<id> and domain:<name> scopes. Unknown persona IDs fail closed (400 unknown_persona); ungranted personas fail closed (403 persona_forbidden).',
          table: {
            headers: ['Preset', 'Scopes Granted'],
            rows: [
              ['WatchTalk Secretary', 'chat, audio, report, delegate, calendar, reminders, domain-write, voice, persona:secretary (plus optional domain:* selections)'],
              ['Coder Agent', 'chat, mcp, persona:coder, domain:code'],
              ['Designer Agent', 'chat, images, mockup, persona:designer, domain:design'],
            ],
          },
        },
        {
          title: 'Briefings & Spoken Audio (/api/v1/briefing)',
          body: 'GET /api/v1/briefing composes a deterministic 4-section executive briefing (progress, delegated-work, calendar, approvals) with no LLM call. Pass ?peek=1 for non-destructive previews, ?tz=<IANA> for timezone-aware calendar boundaries, ?since=<iso> for custom delta windows, and ?format=audio (requires audio + report scopes) to synthesize spokenSummary via TTS (default voice af_bella). POST /api/v1/briefing/speak accepts custom text or composes a briefing directly.',
          code: {
            language: 'bash',
            content: `# Non-destructive briefing preview in America/Chicago
curl -sS "https://127.0.0.1:3588/api/v1/briefing?peek=1&tz=America/Chicago" \\
  -H "Authorization: Bearer $SECRETARY_KEY"

# Spoken MP3 briefing (requires report + audio scopes)
curl -sS "https://127.0.0.1:3588/api/v1/briefing?peek=1&format=audio&audio_format=mp3" \\
  -H "Authorization: Bearer $SECRETARY_KEY" -o briefing.mp3`,
          },
          note: 'The idempotent SQLite scheduler (briefing_deliveries) ensures each (userId, YYYY-MM-DDTHH:MM@timezone) slot fires at most once across restarts. Unsigned non-loopback briefing.ready webhooks are refused.',
        },
        {
          title: 'Automatic In-Chat Tool Loop',
          body: 'Requests with x-eluvix-persona: secretary (or body persona: "secretary") automatically receive a scope-intersected subset of the 15 built-in Secretary tools with a bounded 2-hop tool loop. Send header x-eluvix-secretary-tools: off to disable injection for a request. Tool outputs are scanned with scanToolOutputSecrets and truncated to 8,000 characters.',
          table: {
            headers: ['Scope', 'Tools'],
            rows: [
              ['report', 'report_get, briefing_get'],
              ['calendar', 'calendar_list, calendar_create_event, calendar_sync'],
              ['reminders', 'reminders_list, reminders_create, reminders_complete, reminders_snooze'],
              ['delegate', 'delegate_list, delegate_create'],
              ['domain-write', 'approvals_list, approvals_create, approvals_decide_voice'],
              ['memory', 'secretary_remember_preference'],
            ],
          },
        },
        {
          title: 'Calendar Sync & Recurring Reminders',
          body: 'POST /api/v1/calendar/sync syncs read-only .ics feeds and bidirectional CalDAV. Outbound CalDAV PUT/DELETE writes require both config.calendar.caldav.writeEnabled=true and the domain-write scope (bidirectional downgrades to pull without domain-write; explicit push returns 403). PATCH /api/v1/reminders/:id supports action: "complete" (advances dueAt for daily/weekdays/weekly/monthly recurrence) and action: "snooze" (minutes or until).',
        },
        {
          title: 'Approvals & Voice Safety Boundary',
          body: 'Approvals are payload-hashed, expiring, and decided idempotently. approvals_decide_voice hardcodes channel: "voice" and ignores any channel argument from the LLM. Write adapters default to approvalsWriteEnabled: false and approvalsDryRun: true. ZTAgent cross-gates /api/v1/approvals/:id/decide and /api/v1/delegate when active.',
          table: {
            headers: ['Category', 'Action Kinds'],
            rows: [
              ['Voice-Approvable', 'file-issue, run-report, delegate-work, reminder-complete'],
              ['Tap-to-Approve Only', 'merge, github-merge-pr (SHA-pinned), deploy, payment, publish, health-write, finance-write, close-delegation, openproject-work-package'],
            ],
          },
        },
        {
          title: 'Scope Manifests & Context Assembler (Phase 1a)',
          body: 'Every secretary conversation runs under a server-minted, HMAC-signed scope manifest (default 12h, max 7d) intersecting proved identity scopes with a scope template (health local-only, family local-only, personal/side-conversation/briefing lan, projects cloud-allowed). POST /api/v1/secretary/manifests mints, POST /api/v1/secretary/manifests/:id/close closes (scope switch drops packets); chat accepts x-eluvix-scope / x-eluvix-manifest and returns both headers. The context assembler checks source/partition grants before any fetch, tags packets with provenance, forces health/private packets to local-only models with stop-and-ask when none exists, and audit-logs included/excluded packet ids. Switchyard hard-filters candidates by modelCeiling (secretary-manifest-ceiling explainRoute step). Approval channel is credential-derived (session tap, voice-scoped key voice, other keys api); REST memory and preference writes pass gateTextForMemory; degraded in-memory store fallback is loud via /api/health secretaryStores. A canary suite proves no scope/user/persona bleed. Reuse re-intersects the manifest with the presenting credential (a narrower key sharing the userId cannot widen itself), tool-call budgets are persisted per manifest and charged atomically before execution so they hold across turns, read-only autonomy blocks write tools regardless of approval class, source field limits (health calendar: title/startsAt/endsAt) are projected before data reaches the model, knowledge recall requires a knowledge source grant, background shadow copies obey the model ceiling, cloud strip removes context packets, retention uses stored capture dates, and briefings return only assembler-accepted sections. Phase 1b adds the memory core: total gated episodic capture (turns, tool summaries, briefings, approvals, delegation outcomes) partitioned by (owner, scope), tap-only semantic promotion with contradiction surfacing/supersession/decay, versioned procedural rules, forget-on-word verifiable deletion with proof counts, a debrief uncertainty backlog surfaced only at idle moments or as a briefing footer, and FTS5 BM25 + recency/confidence retrieval into assembler packets. Inspector/promotions/forget/extract/debrief REST routes are two-layer authed with credential-derived tap channels; MCP memory is propose-only (decide/forget never MCP). Memory routes fail closed without a grant: private scopes need domain grants or a manifest, omitted scope defaults to personal for API/voice keys, retention/forget/scheduling are confined to the gated scope (including legacy partitions), exports are uncapped with an explicit truncated flag, legacy note deletes remove exactly their linked episodic copy, embedding inserts are existence-guarded against forget, and debrief surfacing counts due items in SQL past any resolved backlog.',
          table: {
            headers: ['Scope', 'Model ceiling', 'Gate'],
            rows: [
              ['health', 'local-only', 'domain:health required'],
              ['family', 'local-only', 'domain:family required'],
              ['personal', 'lan', 'default scope'],
              ['side-conversation', 'lan', 'side memory only'],
              ['briefing', 'lan (health packets force local-only)', 'templated union'],
              ['projects', 'cloud-allowed', 'delegate_create prepare-and-tap'],
            ],
          },
        },
        {
          title: 'Visual Node, Diagnostics, Phase 1c & MCP Tools',
          body: 'SecretaryPersonaNode exposes times, timezone, schedulerEnabled, webhookUrl, webhookSecret, ttsVoice (default af_bella), approvalsWriteEnabled, approvalsDryRun, caldav, icsFeedUrl, defaultScope, autonomyPerTask (prepare-and-tap | autonomous | read-only), and autoRetentionEnabled (conditionally compiled). Diagnostics report SECRETARY_INVALID_TIME, SECRETARY_WEBHOOK_MISSING_URL, SECRETARY_INSECURE_CALDAV_WRITE, and SECRETARY_PRIVATE_DEFAULT_SCOPE_CLOUD (with one-click reset to personal). Phase 1c adds GET /api/v1/secretary/manifests (active manifests, persisted tool counts, templates), POST /api/v1/secretary/tick (idempotent briefing.ready, signed debrief.due webhook, and daily per-scope runRetention), GET /api/v1/calendar?includeConflicts=1&freeSlotMinutes=30, calendar_find_free_slots in the Secretary tool loop, and the upgraded /secretary console (scope switching, autonomy, quick-chat, memory core, debrief resolver, conflict badges, free slots). MCP eluvix_secretary_calendar supports list, create, sync, conflicts, and free_slots alongside eluvix_secretary_briefing, eluvix_secretary_reminders, eluvix_secretary_approvals, eluvix_secretary_memory, and resource eluvix://briefing/latest. DesktopRouterServer mirrors /v1/briefing, /v1/briefing/speak, /v1/calendar/sync, /v1/keys, /v1/reminders/:id, /v1/secretary/manifests*, /v1/secretary/memory*, /v1/secretary/debrief*, and /v1/secretary/tick.',
        },
      ],
    },
  },
];
