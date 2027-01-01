# Eluvix

[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22.13.0+-green.svg)](https://nodejs.org/)
[![Next.js](https://img.shields.io/badge/Next.js-14.2-black.svg)](https://nextjs.org/)
[![Vitest](https://img.shields.io/badge/Vitest-Passing-brightgreen.svg)](https://vitest.dev/)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)

**Eluvix** is a sovereign **tokenomics mitigation** and multimodal AI routing operating system, disaggregated inference coordinator, native MCP server, and visual node studio. It unites on-premises GPU clusters (NVIDIA CUDA or AMD ROCm), local containers, and frontier cloud models behind universal OpenAI (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/audio/*`, `/v1/images/generations`), Anthropic (`/v1/messages`), and Model Context Protocol (`/v1/mcp` & `eluvix-mcp` stdio) endpoints—shifting routine LLM and autonomous agent token burn onto `$0.00` local hardware while reserving frontier cloud spend for complex reasoning.

---

## 🌟 Key Capabilities

- **Prompt Caching, Universal Structured Outputs, Streaming Output Guard DLP & Real OTLP Exporter (v1.2)**: Preserves Anthropic `cache_control` breakpoints and discounts cached input tokens (`X-Eluvix-Cache-Read-Tokens`), enforces `response_format: { type: "json_schema" }` across vLLM (`guided_json`), SGLang, Ollama (`format`), and RamaLama with automatic fence repair and verifier escalation (`X-Eluvix-Schema-Validation`), scans live SSE token streams with a sliding holdback window to redact split-token secrets/PII before reaching the client (`X-Eluvix-Output-Guard`), and exports OpenTelemetry (`OTLP/HTTP JSON` + Langfuse) `gen_ai.*` & `eluvix.*` root/child spans (`X-Eluvix-Trace-Id`).
- **Hashed Scoped Keys, Secret References & Tamper-Evident Audit Chain (v1.2)**: Automatically migrates plaintext `keys.json` tokens in place to SHA-256 `keyHash` + `keyPrefix` with per-key `scopes`, `expiresAt`, `maxDailySpendUsd`, and sliding-window `rpm`; resolves `env:`, `file:`, `bao:` (OpenBao/Vault KV v2), and `keychain:` secret references at outbound request time; and maintains a cryptographically verifiable SHA-256 hash chain in SQLite `audit_events` (`GET /api/v1/audit?verify=1`).
- **Live Engine Load Signals, Batch API, Cross-Encoder Rerank, Prompt Registry & Webhooks (v1.2)**: Scrapes vLLM/SGLang `/metrics`, Ollama `/api/ps` (warm VRAM residency), and ComfyUI `/queue` (`X-Eluvix-Engine-Load`), runs asynchronous OpenAI-compatible `/api/v1/files` & `/api/v1/batches` jobs with `CooperativeVramArbiter` yielding, exposes `POST /api/v1/rerank` (`X-Eluvix-Rerank-Model`), manages versioned system prompts with eval-gated `@production` promotion (`GET/POST /api/v1/prompts`, `X-Eluvix-Prompt`), and dispatches HMAC-SHA256 signed Slack/Discord/ntfy/JSON webhooks (`/api/v1/webhooks`).
- **Universal Wire-Protocol Gateway (`/v1/messages`, `/v1/responses`, `/v1/embeddings`)**: Drop-in support for **Anthropic Claude Code & SDKs** (`/api/v1/messages` with `x-api-key` auth, `thinking_delta`, `tool_use`), **OpenAI Codex CLI & Agents SDK** (`/api/v1/responses` stateful `previous_response_id` chaining in SQLite honoring `store: false`), **Matryoshka Dimension-Pinned Embeddings** (`/api/v1/embeddings`), and automatic vendor model capability-tier aliasing (`claude-*-haiku*` / `*-mini` &rarr; `$0.00` sovereign local `simple`).
- **Multica Model Backend (OpenCode)**: Serves Eluvix-routed models to [Multica](https://github.com/multica-ai/multica)-driven OpenCode agents — point the daemon machine's `opencode.json` provider at `http://127.0.0.1:3588/api/v1` with a chat-scoped `elx_` key (spend-capped via `maxDailySpendUsd`), reference models as `eluvix/<model>`, and deliver the key per-agent with `multica agent env set`. The desktop server offers the same contract at `http://127.0.0.1:3001/v1` with its per-install token, including SSE synthesis when an upstream answers JSON to a `stream: true` request. Network integration only — Eluvix never bundles Multica.
- **Speculative Cascades, Online Thompson Bandit & SFT/DPO Distillation**: Dedicated **`SpeculativeCascadeNode`** (`#draft`, `#verifier`, `#shadow-student`) performing buffer-verify confidence checks before SSE flush (zero corrupted half-streams), **`thompson-bandit`** contextual routing backed by SQLite Beta posteriors, async `#shadow-student` mirroring + Playground Arena voting (`POST /api/v1/distillation/vote`), and one-click `chat` / `sft` / `dpo` JSONL export (`GET /api/v1/export`).
- **Dual-Transport Sovereign MCP `2025-06-18` Server (`POST /api/v1/mcp` & `plugins/eluvix`)**: Exposes 17 annotated tools (`eluvix_route_chat`, `eluvix_generate_media`, `eluvix_transcribe_or_speak`, `eluvix_explain_route`, `eluvix_list_models`, `eluvix_privacy_scrub`, `eluvix_embeddings`, `eluvix_rerank`, `eluvix_run_eval`, `eluvix_memory_query`, `eluvix_memory_store`, `eluvix_multica_memory_store`, `eluvix_cluster_telemetry`, plus `switchyard_*` capability tools) and redacted `eluvix://` resources over Streamable-HTTP (`405` on `GET text/event-stream` & `DELETE`) and pure-NDJSON `stdio` (`agy-node` / `eluvix-mcp`, concurrent dispatch, `notifications/cancelled`, `mtimeMs` config cache, sandboxed media/audio file I/O, and optional `--remote --fallback-local` gateway bridge) with `ELUVIX_HOPS` / `x-eluvix-hops` loop protection. Includes an installable Google Antigravity plugin bundle (`plugins/eluvix/` via `node scripts/install-antigravity-plugin.mjs`), while Multica and Paperclip agents connect over stdio or Streamable HTTP to share one gated memory context. Every memory write passes the forced-strength T5 response gate (injection blocked fail-closed, PII redacted).
- **Headless Sovereign Audio (`AudioVoiceNode`) & Cooperative GPU VRAM Arbiter**: OpenAI-compatible `POST /api/v1/audio/transcriptions` (Speaches Faster-Whisper `:8005` / `whisper.cpp`) and `POST /api/v1/audio/speech` (Kokoro-FastAPI `:8880` / Piper TTS), plus a **Cooperative GPU VRAM Arbiter** that cleanly unloads idle Ollama models (`keep_alive: 0`) before ComfyUI renders and frees idle ComfyUI VRAM (`POST /free`) before LLM inference without ever stopping containers.
- **Golden Eval Suites (`eluvix-eval` CLI & In-Editor `EvalGateDrawer`)**: Verify routing assertions, PII redaction, and prompt-injection blocks at `$0.00` cost (`mode: "dry-run"`) or live upstream regex checks (`mode: "live"`) via `POST /api/v1/evals/run`, `npx eluvix-eval run suite.json` (CI exit `0`/`1`), or **Verify Before Apply** inside `/editor`.
- **Gemini 4 Carbon First-Class Support (1M Context & Granular Effort)**: Flagship integration for `gemini-4-carbon` via Google Antigravity (`agy`) with 1,000,000-token context, 64,000 max output tokens, multimodal vision, and automated thinking effort variants (`-low`, `-medium`, `-high`, `-xhigh`, `-max`).
- **ComfyUI Local Media Synthesis (`:8188`) & Modality-Aware Switchyard**: Generates sovereign images, video clips, and 3D meshes via an OpenAI-compatible `POST /v1/images/generations` endpoint backed by ComfyUI workflow DAGs (`flux-txt2img`, `sdxl-txt2img`, `wan21-txt2vid`, `hunyuan3d-mesh`), with automated modality intent isolation on `model: "auto"` and an SSRF-guarded HTTPS media proxy.
- **RamaLama Rootless OCI Containers (`:8080`)**: Deploys GGUF models inside rootless Podman/Docker containers with systemd Quadlet `.container` unit generation, `--rag` OCI knowledge binding, SELinux confinement, and `--network=none` air-gapping.
- **Eluvix Visual Node Routing Editor Pro Studio (`/editor`)**: 30+ specialized nodes with **Spotlight Command Palette (`Cmd+K`)**, **50-state deep Undo/Redo (`Cmd+Z`)**, **Deterministic Sugiyama Topological Auto-Layout**, **Interactive Live Route Simulator** (emerald/amber animated edge overlays), **Golden Eval Gate (`🧪 Evals`)**, and **One-Click Diagnostic Auto-Fix**.
- **Playground 2.0**: Multimodal evaluation studio with **real-time SSE streaming speedometer (TTFT ms & tok/s)**, **drag-and-drop/clipboard Vision attachments**, **ComfyUI Image & Media Studio**, **A/B Split Arena with DPO Preference Voting**, and collapsible `<think>` reasoning accordions.
- **Observability 2.0 & Rolling 24h Cloud Spend Guardrails**: Native **Prometheus `0.0.4` metrics exposition (`/api/v1/metrics`)** (including `eluvix_vram_evictions_total` & `eluvix_vram_active_workloads`), rolling 24-hour cloud spend caps in SQLite (`maxDailySpendUsd`), `prefer-local` / `strict-local` / `reject` guardrails, `X-Eluvix-Budget-Fallback: local-sovereign` headers, and a live 24h Spend Meter in `/observability`.
- **Paperclip Agent Org Integration (`@eluvix/paperclip-adapter` & `@eluvix/paperclip-plugin`)**: Full 3-tier [Paperclip](https://github.com/paperclipai/paperclip) integration featuring `eluvix/*` virtual Switchyard models across `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/route-explain`, and `DesktopRouterServer`; an isolated `eluvix_local` OpenCode harness adapter with mid-run virtual tier escalation, `SecretRef` (`env:`, `file:`, `bao:`, `vault:`, `keychain:`) HMAC signing, and authoritative `costStatus: "reported"` correlation; intra-heartbeat trajectory step tiering (`X-Eluvix-Step-Tier`); company/issue episodic memory sub-partitions (`${userId}::pc:${companyId}`); admin Scoped API Key Manager (`/api/v1/keys` & `/configurator` tab) with per-key `companyIds`/`maxTier`/`maxCostPer1kUsd` ceilings; `PaperclipBridgeNode` + Route Simulator Paperclip controls + `paperclip-org-governance` Golden Eval suite; 5 bundled React plugin UI slots; `off | advisory | shadow | auto | auto-with-approval` task assignment with Auto-Assign Safety Fuse, governance webhooks (`paperclip.*`), cached SQLite candidate embeddings (`paperclip_embedding_cache`), and long-horizon `telemetry_daily_rollups` (`docs/paperclip/e2e.md`).
- **Zero-Trust Confidential Silicon (AMD SEV-SNP / Intel TDX / NVIDIA H100 & B200 CC)**: Enforces hardware-attested TEE routing (`require-dual-attestation`, `require-tee`, `prefer-tee`), verifying **VMPL 0**, **Restricted Injection (`#HV`)**, **384-bit Launch Measurements**, **NVIDIA SPDM 1.2 RIMs**, and **512-bit `REPORT_DATA` binding** (`SHA512(nonce || ephemeral_pubkey)`) with fail-closed HTTP 503 protection and encrypted `tmpfs` model weight unsealing.
- **Hardware-Tuned vLLM Serving (`recipes.vllm.ai`) & HBM + NVRAM Offloading**: Browse 567+ official model recipes inside the `vllmNode` editor card, auto-map detected NVIDIA/AMD/Intel/Apple GPUs to `recipes.vllm.ai` hardware profiles via `/api/v1/vllm/recipes`, configure Tiered KV Cache offloading (`OffloadingConnector` + `TieringOffloadingSpec` or `LMCacheConnectorV1` + `lmcache_config.yaml`) and Model Weight offloading (Zero-Copy UVA `--cpu-offload-gb` or `--offload-backend prefetch`), compile shell-safe `vllm-recipe.sh` / `vllm-offload.sh` manifests, and override Docker Compose with real tuned `vllm/vllm-openai` containers (`build: !reset null`, `vllm_hf_cache`).
- **Disaggregated LLM Serving (RDMA / RoCEv2)**: Separates compute-bound prompt Prefill ($>2,048\text{ FLOPs/Byte}$) from memory-bound auto-regressive Decode ($16\text{–}32\text{ FLOPs/Byte}$) across 100G/200G/400G/800G fabrics using **vLLM NIXL** and **SGLang Mooncake** layer-pipelined connectors.
- **DeepSeek MLA & GQA KV-Cache Modeling**: Built-in KV-footprint math modeling Grouped-Query Attention ($160\text{ KiB/tok}$ in FP8) vs. DeepSeek Multi-Head Latent Attention ($34.3\text{ KiB/tok}$ in FP8, a **$4.66\times$ compression**).
- **Switchyard Prefill-Isolation, ETTC & Radix Prefix Affinity**: Steers heavy prompts ($\ge 1,024$ tokens) to dedicated prefill workers, models Expected Time-to-Completion across TTFT, decode speed, and `<think>` amplification (`ettcRouting`), and combines exact prefix hashes with a chunk-boundary `PrefixRadixTree` to pin multi-turn extensions to warm KV-cache GPUs.
- **Remote Eluvix GPU Peer Federation (`EluvixPeerNode` & `@eluvixos/router-core/eluvix-peer`)**: Pair a CPU-only Eluvix gateway (such as `axonwall`) with a second Eluvix instance running on a LAN or Tailscale (`100.64.0.0/10`) GPU machine (`:3588` or Desktop `:3001`) to discover and route across remote `vLLM`, `Ollama`, `llama.cpp`, `RamaLama`, and `ComfyUI` backends (chat, embeddings, audio STT/TTS, rerank, and `/v1/images/generations`) at `$0.00` sovereign cost under `egressPolicy: "local-only"`, with pre-handshake SHA-256 TLS certificate pinning (`probeTls`), `x-eluvix-peer-chain` cycle protection, `x-eluvix-remote-upstream` attribution, and synchronized Billama (`blm_live_...` / `EluvixProviderAgent`) failover.
- **LiteRT-LM On-Device Upstream (`litertNode`, `:9379`) & Antigravity SDK Local-Model Recipes**: Routes chat (SSE streaming) and embeddings to Google's `litert-lm serve` OpenAI-compatible server for imported Gemma 4 / Qwen `.litertlm` checkpoints at `$0.00` under `egressPolicy: "local-only"`, with `/v1/models` discovery, Visual Editor/compiler/decompiler/diagnostics wiring, and desktop parity. Docs carry the honest Antigravity SDK recipes (`LiteRTAgentConfig` direct, `LocalOpenAIAgentConfig` against unauthenticated Ollama/LM Studio) including the verified limitation that the SDK cannot send an `Authorization` header, so it cannot call the Eluvix gateway or desktop daemon as its model backend (the `antigravity-sdk` harness hosts the agent instead).
- **First-Class `llama.cpp`, vLLM Offload & Zero-VRAM Checkpoint Inspector**: Orchestrates `llama-server` (`:8081` `/slots` + `/props`) alongside vLLM `64K` page-aligned offloading (`block_size: 64`, `FSOffloadingSpec` `cuFile` GDS) and admin-only header-only `.safetensors` inspection (`POST /api/v1/vllm/inspect-checkpoint`).
- **Split TTFT vs. ITL Telemetry**: Measures Time to First Token (TTFT) and Inter-Token Latency (ITL) per request, tracking real-time **SLA Goodput %** ($\text{TTFT} \le 1,500\text{ms}, \text{ITL} \le 30\text{ms/tok}$).
- **Autonomous Agent & SWE Harness Mesh**: First-class gateways for coding agents including **OpenHands**, **Devin**, **SWE-bench**, **TrueForge**, and **Antigravity**, coupled with isolated **Sandboxes** (Docker, gVisor, Firecracker).
- **Antigravity SDK Harness (`harness/antigravity-sdk`)**: Eluvix hosts a Google Antigravity SDK agent (`google-antigravity==0.1.24`, operator-installed, never bundled) via a shipped Python runner — `litert` on-device `.litertlm` (GPU/NPU), `openai` unauthenticated local servers (Ollama/LM Studio), and `gemini` cloud modes with mode-decided locality under `egressPolicy: "local-only"`, deny-by-default tool policies, per-session conversation resume, optional identity-scoped Eluvix MCP tools, and an explicit refusal of nested dispatch back into the gateway (the SDK cannot send auth headers).
- **Multica Harness Dispatch (`harness/multica`)**: Dispatches real coding work into a separately deployed [Multica](https://github.com/multica-ai/multica) workspace — create issue, assign agent, poll runs, steer the live run — via the operator-installed `multica` CLI, review-gated (`--pr-auto-complete off`) with per-user PAT auth. Opt-in transcript ingestion (`ingestTranscripts`) pulls terminal run transcripts into memory through the T5 scan gate (injection blocked, PII redacted), deduped per run. Network integration only — Eluvix never bundles Multica.
- **Harness² Deep/Batch Harness (`harness/harness2`)**: Recursive harness refinement ([google-research/harness2](https://github.com/google-research/harness2), Apache-2.0, pinned commit `6868817`) as an opt-in deep-tier node — a shipped Python runner implements the upstream `BenchmarkAdapter` protocol for one ad-hoc task and drives `core.schedule.run_task` (no judge) under the operator's own Harness² install; Eluvix never bundles it. OpenCode executor by default with solver/improver routed back through the gateway (`eluvix/...`), Codex executor via the Eluvix Responses API, `k` 1–5, parallel/sequential modes, 30m default batch timeout with process-group kill, cloud-by-default locality (operator assertion only), and a chat-scoped capped `elx_` key injected into the child environment only. Live Harness² run not yet executed — first dispatch is the proof.
- **CrewsAIdarr Driven-Run Harness (`harness/cai`)**: Eluvix drives the operator-installed `cai` CLI (CrewsAIdarr, the aider fork; `pip install crewsaidarr` — never bundled) as a one-shot batch agent in a real git repo — argv-array spawn (`cai --message … --yes --no-check-update --no-auto-commits`), cwd canonicalised to the target repo, child env scrubbed plus exactly `OPENAI_API_BASE` (the gateway) and one chat-scoped, spend-capped `elx_` key with its own owner. File tools auto-approved, shell denied unless explicitly allowed (never `--yolo`), `orchestrate`/`delegate` stripped from auto-approve, auto-commit off: the real git diff comes back per-file for human review, and exit 0 with an empty diff is reported as no-edits (the diff, not the exit code, is the result). Usage measured from `request_logs` by key owner + run window, never estimated. MCP memory seam via `mcpServers` passthrough (0600 temp file) or `cai.mcpEnabled` local `eluvix-mcp` stdio. Cloud-by-default locality (operator assertion only), 15m batch timeout with SIGTERM→SIGKILL, 8 MiB stdout cap, editor node panel + compiler/decompiler/diagnostics. Live verification is operator-run (`docs/cai-harness-runbook.md`) — not yet run live.
- **Stateful Memory & RAG**: Temporal knowledge graphs (**Graphiti**), semantic preference memory (**Mem0**, **Letta**), dual-level RAG (**LightRAG**), and sub-millisecond **Semantic Caching**.
- **Secretary Mode 2.0 & Phase 1c (`/secretary` & `SecretaryPersonaNode`)**: Voice-first executive briefings (`?peek=1`, `?tz=`, `?format=audio`), automatic scope-gated in-chat tool loop (with `calendar_find_free_slots`), recurring/snoozed reminders, calendar conflict detection & free-slot finder, SSRF-guarded bidirectional CalDAV & `.ics` sync, idempotent maintenance/debrief/retention scheduler (`POST /api/v1/secretary/tick`), per-task autonomy (`prepare-and-tap`/`autonomous`/`read-only`) & manifest inspector (`GET /api/v1/secretary/manifests`), 3-layer Memory Core inspector & Forget-on-Word proof, expanded approval adapters (`file-issue`, `run-report`, `delegate-work`, `reminder-complete`, plus tap-only `github-merge-pr` & `openproject-work-package`), WatchTalk scoped key preset, and 5 `eluvix_secretary_*` MCP tools.
- **Secretary Scope Manifests & Context Assembler (Phase 1a, `@eluvixos/router-core/secretary/manifest` + `secretary/assembler`)**: Every secretary conversation now runs under a server-minted, HMAC-signed, expiring scope manifest (health/family `local-only`, personal/side-conversation/briefing `lan`, projects `cloud-allowed`; default 12h, max 7d) intersecting proved identity scopes with scope templates — private scopes fail closed, scope switch closes and re-mints with no packet residue, child manifests are strict subsets. The context assembler enforces source/partition grants before any fetch, provenance-tags packets, forces health/private packets to local models with structured stop-and-ask, and audit-logs included/excluded packet ids; Switchyard hard-filters by `modelCeiling` with a `secretary-manifest-ceiling` explainRoute step; chat/briefing carry `x-eluvix-manifest`/`x-eluvix-scope`; `request_logs` gains `manifest_id`/`scope`. Holes closed: approval channel is credential-derived (session `tap`, `voice`-scoped key `voice`, other keys `api`; body channel refused on mismatch), REST memory + preference writes pass `gateTextForMemory`, persona/scope domain ceilings are enforced in production recall, and degraded in-memory store fallback is loud (`/api/health` `secretaryStores`). Proven by a canary suite planting per-scope/user/persona codewords and adversarially extracting across scopes, users, personas, tools, scope switches, REST gates, and MCP with mocked models, including negative controls for assembler denial and channel derivation. Reuse re-intersects the manifest with the presenting credential (a narrower key sharing the userId cannot widen itself), tool-call budgets are persisted per manifest and charged atomically before execution so they hold across turns, read-only autonomy blocks write tools regardless of approval class, source field limits (health calendar: title/startsAt/endsAt) are projected before data reaches the model, knowledge recall requires a knowledge source grant, background shadow copies obey the model ceiling, cloud strip removes context packets, retention uses stored capture dates, and briefings return only assembler-accepted sections.
- **Secretary Memory Core & Debrief Backlog (Phase 1b, `@eluvixos/router-core/secretary/memory-core`)**: Strictly per-user, `(owner, scope)`-partitioned memory (builtin SQLite behind an abstract, ownership/RLS-shaped interface; Supabase-or-further later). Total gated episodic capture (turns, tool summaries, briefings, approvals, delegation outcomes; chat write-back gates user + assistant and redacts instead of skip-or-raw), real per-scope retention deletion with audit counts, tap-only semantic promotion (deterministic extraction + optional local-model hook, no live calls; health/identity/relationship always tap, no auto-confirm path) with contradiction surfacing, supersession validity, and decay, versioned tap-approved procedural rules, forget-on-word verifiable deletion across episodic/semantic/procedural/debrief/FTS5/embeddings/legacy items with proof counts, and a debrief uncertainty backlog surfaced only at idle moments or as a briefing footer. Retrieval is FTS5 BM25 + recency/confidence fusion into assembler packets (embeddings local-model hook interface, mocked in tests). REST inspector/promotions/forget/extract/debrief routes with credential-derived tap channels; MCP memory propose-only. Memory routes fail closed without a grant: private scopes need domain grants or a manifest, omitted scope defaults to personal for API/voice keys, retention/forget/scheduling are confined to the gated scope (including legacy partitions), exports are uncapped with an explicit truncated flag, legacy note deletes remove exactly their linked episodic copy, embedding inserts are existence-guarded against forget, and debrief surfacing counts due items in SQL past any resolved backlog. Canary extension proves deletion, promotion-without-tap impossibility, and cross-user/scope isolation with negative controls.
- **Secretary Console Backend, Projects Provider & Scheduler Daemon (Phase 1c, `@eluvixos/router-core/secretary/projects` + `secretary/console`)**: The briefing scheduler now starts with the Next.js server (`instrumentation.ts`, singleton-guarded, `ELUVIX_BRIEFING_SCHEDULER=off` disables) and delivers slot-deduped signed briefings composed through the same manifest-gated path as `GET /api/v1/briefing`, projects-first scopes only, with the idle-moment debrief footer (backlog count + schedule offer) at/above threshold. Paperclip/GitHub/Multica-delegation read context enters chat as provenance packets (briefings reuse the progress report's single connector run) (`paperclip`/`github`/`delegation` manifest sources; ungranted sources denied before fetch, SSRF-validated connector egress, SecretRef credentials never printed). Console APIs: owner-scoped `GET /api/v1/secretary/audit` (manifest + assembler included/excluded), `GET/PUT /api/v1/secretary/autonomy` (per-task defaults, `prepare-and-tap` locked default, owner overrides applied at manifest mint), and `GET /api/v1/secretary/commitments` (due reminders + delegations + approvals board, manifest-gated sections).
- **Privacy, Neural Classifier Guard, ZTAgent Zero-Trust Gate & Socket-Pinned SSRF Defense**: In-flight PII masking/blocking (API keys, SSNs, credit cards, emails), heuristic + optional `Qwen3Guard` / `Llama-Guard` neural classifier sidecar, **Hybrid ZTAgent Zero-Trust Containment** (`ZtAgentNode` & `@eluvixos/router-core/ztagent`: SQLite identity containment blocklist, 24h anomaly thresholds, destructive-command signatures, OPA Rego evaluation, HMAC revocation webhooks, and optional ZTAgent Core sidecar), and single-lookup socket-pinned DNS fetch (`pinned-fetch.ts`).
- **Dual-Protocol Same-Port TLS Auto-Upgrade**: Userspace first-byte demuxing on port `3588` (`apps/nextjs/server.mjs`: a Node `net` server reads the first byte — `0x16` TLS ClientHello goes to the HTTPS server, anything else to the HTTP server). Plaintext HTTP **browser navigation** receives an `HTTP 308` redirect to HTTPS on the exact same port; `/api/` requests on port 3588 are served directly over plain HTTP by design, so API clients must use `https://127.0.0.1:3588`.
- **Interactive Roofline & RDMA Lab**: Client-side simulator on `/provider` modeling arithmetic intensity, network wire time, layer overlap %, and exposed TTFT overhead across hardware architectures.
- **Monetize Idle Compute**: Decentralized Billama Provider daemon allowing developers to sell idle GPU compute time with instant consumer preemption.

---

## 🏗️ System Architecture

```mermaid
graph TD
    Client["Client / Agent (OpenCode, Cursor, Python SDK)"] -->|HTTPS / HTTP Port 3588| Demux["Same-Port TLS Auto-Upgrade"]
    Demux --> Gateway["Eluvix Gateway Engine"]

    subgraph Security & Guardrails
        Gateway --> Privacy["Privacy Guard (PII Token Masking)"]
        Privacy --> Semantic["Semantic Guard (Injection Defense)"]
        Semantic --> Complexity["Complexity & Vision Estimator"]
    end

    subgraph Switchyard Routing Engine
        Complexity --> Switchyard["Switchyard Traffic Balancer"]
        Switchyard -->|Prefill Isolation| PDCheck{"Tokens >= 1024?"}
        PDCheck -->|Yes| PrefillNode["Prefill Pool (vLLM / SGLang TP4)"]
        PDCheck -->|No| DecodeNode["Decode Pool (Low-Latency GEMV)"]
        Switchyard -->|Prefix Hash Match| PrefixAffinity["KV Prefix-Affinity Cache"]
        Switchyard -->|Fallback Cascade| Fallback["Tiered Multi-Provider Fallback"]
    end

    subgraph High-Speed Fabric
        PrefillNode -.->|Layer-Pipelined RDMA Write| DecodeNode
        PrefillNode --> ConnectX["ConnectX-6/7/8 RoCEv2 / InfiniBand"]
        DecodeNode --> ConnectX
    end

    subgraph Agent & Memory Mesh
        Switchyard -.-> SWE["SWE Harnesses (OpenHands, TrueForge)"]
        SWE --> Sandbox["Execution Sandbox (Docker / gVisor)"]
        Switchyard -.-> Memory["Memory & RAG (Graphiti, LightRAG)"]
        Switchyard -.-> Arena["Consensus Tournament & Judge"]
    end

    subgraph Telemetry & Audit
        Gateway --> DB[("Local SQLite (WAL Mode)")]
        DB --> Metrics["TTFT, ITL, KV Wire, Goodput SLA"]
        DB --> JSONL["Fine-Tuning JSONL Export"]
    end
```

---

## 🧩 Visual Routing Studio & Templates

The interactive node editor at `https://127.0.0.1:3588/editor` provides drag-and-drop orchestration with 22 bundled production templates:

| Template | Focus | Key Nodes Included |
| :--- | :--- | :--- |
| **Zero-Trust Confidential Enclave** | Hardware TEE Attestation | Confidential Enclave (`require-dual-attestation`), Switchyard, vLLM SEV-SNP + H100 CC-On, SGLang TDX + B200 TEE-I/O |
| **Disaggregated RDMA Cluster** | Ultra-Low-Latency Serving | Switchyard (`prefill-isolation`), vLLM Prefill (NIXL), vLLM Decode, SGLang Mooncake |
| **Consensus RAG & SWE Mesh** | Autonomous Coding & Quality | OpenHands Harness, Docker Sandbox, Graphiti Memory, Consensus Judge Arena |
| **Full Production Stack** | Sovereign Defense & Hybrid | Privacy Guard, Semantic Guard, Switchyard, Local Engines, Cloud Fallback |
| **Privacy First Zero-Trust** | Air-Gapped Data Protection | Strict PII Anonymization, Prompt Injection Defense, Local vLLM/Ollama only |
| **High-Throughput Batching** | Heavy Workload Processing | Semantic Cache, Fallback Chain, High-Priority Engine Clusters |

---

## 🚀 Quickstart

### Prerequisites
- **Node.js**: `v22.13.0+ LTS` (uses built-in `node:sqlite` and native ESM)
- **pnpm**: `v11.0.0+`
- **GPU Acceleration (Optional)**: NVIDIA CUDA (Driver 535+) or AMD ROCm 6.2+
- **Docker & Compose**: `v2.20+` (for containerized deployments)

### 1. Local Development
```bash
# 1. Clone repository
git clone https://github.com/Eluvixrouter/eluvix.git
cd eluvix

# 2. Configure credentials
cp .env.example .env
# Edit .env and set your ADMIN_PASSWORD

# 3. Install dependencies & build core
pnpm install
pnpm dev
```
Open **`https://127.0.0.1:3588`** in your browser.

### 2. Modular Docker Compose Deployment
Eluvix features a split, pick-and-choose compose architecture in `docker/compose/`:

```bash
# Start Core Gateway & UI only
# (Fragments cannot run standalone: they reference the eluvix-net network
# defined in the root compose, and every service is profile-gated, so use
# the root compose with --profile.)
docker compose --profile core up -d

# Start Core + Local Inference Engines (vLLM & SGLang)
docker compose --profile core --profile inference up -d

# Start Full Production Mesh (Gateway + Inference + SWE Harnesses + Memory)
docker compose --profile core --profile inference --profile harnesses --profile memory up -d
```

---

## 📖 Documentation Index

- [**System Architecture Deep Dive**](docs/architecture.md): Request pipeline, complexity scoring, and failover mechanics.
- [**Zero-Trust Confidential Silicon (TEE)**](docs/confidential-computing-tee.md): AMD SEV-SNP RMP, Intel TDX S-EPT, NVIDIA H100 `SWIOTLB` vs. B200 `TEE-I/O`, and IETF RATS Dual-Attestation.
- [**Disaggregated Serving & RDMA Fabrics**](docs/disaggregated-serving-rdma.md): Roofline math, DeepSeek MLA compression, NIXL/Mooncake pipelining, and RoCEv2 tuning.
- [**Next-Gen Routing Nodes & Agent Mesh**](docs/next-gen-nodes.md): Harness, Memory, Sandbox, KnowledgeBase, Consensus, and Fallback nodes.
- [**Secretary Mode 2.0**](apps/githubio/src/app/docs/secretary/page.mdx): Full guide to `/secretary`, `SecretaryPersonaNode`, spoken briefings, in-chat tool loop, bidirectional CalDAV/`.ics` sync, recurring reminders, approvals & voice safety, and MCP tools.
- [**Personas & Secretary Progress Report**](docs/personas.md): Coder/designer/secretary personas with memory scopes, domain connectors (Paperclip, GitHub), and the voice-ready progress report for WatchTalk.
- [**Paperclip Integration & E2E Runbook**](docs/paperclip/e2e.md): `eluvix/*` virtual Switchyard models, `eluvix_local` OpenCode adapter, `@eluvix/paperclip-plugin`, HMAC context signing, and offline E2E harness.
- [**Modular Docker Compose Guide**](docs/docker-modular-compose.md): Pick-and-choose deployment recipes and profile management.
- [**Interactive Web Docs**](apps/nextjs/src/app/docs/docs-data.ts): Built-in in-app documentation at `https://127.0.0.1:3588/docs`.

---

## 🧪 Testing & Verification

Eluvix maintains a comprehensive test suite across the monorepo:

```bash
# Test router core (91 active test files, 1046 passing tests; 1 opt-in live-ollama smoke skip)
npm --prefix packages/router-core test

# Test Paperclip plugin & adapter packages (4 test files, 31 tests)
npm --prefix packages/paperclip-plugin test && npm --prefix packages/paperclip-adapter test

# Run offline Paperclip x Eluvix full-stack E2E harness (loopback HTTP + SQLite + adapter + plugin; also run in CI)
node scripts/paperclip-e2e.mjs

# Test Next.js application & Eluvix Visual Node Routing Editor (45 test files, 369 tests)
npm --prefix apps/nextjs test

# Test Desktop application (2 test files, 22 tests)
npm --prefix apps/desktop test

# Run Golden Routing & Security Regression Eval Suite from CLI
npx eluvix-eval run suite.json

# Run full monorepo production build (builds only — run the test commands above to verify the suites; 142 passing Vitest files / 1468 tests + offline E2E)
pnpm build
```

---

## ⚖️ License
Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE).
