# Eluvix MCP Tools, Resources & Templates Reference

Reference for invoking all **17 MCP tools**, reading all **6 `eluvix://` resources**, and resolving the **`eluvix://route-explain/{prompt}`** URI template on MCP protocol `2025-06-18` (with `2025-03-26` / `2024-11-05` fallback negotiation).

> For eager tools (`eluvix_explain_route`, `eluvix_memory_query` in `mcp_config.json`), call `mcp_<serverName>_<toolName>` directly. For lazy tools, read `<appDataDir>/mcp/<serverName>/<toolName>.json` first, then invoke `call_mcp_tool({ ServerName, ToolName, Arguments })`.

---

## 1. Routing, Discovery & Evaluation Tools

### `eluvix_route_chat`
Route a prompt through Switchyard, Speculative Cascade, Thompson Bandit, ETTC ranking, PrivacyGuard, and PromptGuard.
- `prompt` *(string, required)*: User prompt.
- `model` *(string)*: Target model or Switchyard virtual alias (`"auto"`, `"eluvix/fast-local"`, `"eluvix/code-specialist"`, `"eluvix/heavy-reasoning"`, `"eluvix/frontier-verified"`).
- `system` *(string)*: Optional system instruction.
- `temperature` *(number, `0.0`–`2.0`)*, `max_tokens` *(number, `1`–`131072`)*.

### `eluvix_explain_route` *(usually eager)*
`$0.00` deterministic dry-run trace returning complexity score/label, modality, active egress policy, Switchyard steps, and winning upstream.
- `prompt` *(string, required)*, `model` *(string, default `"auto"`)*.

### `eluvix_list_models`
List configured engines, models, virtual aliases, vision capabilities, and `$0.00` vs per-1k token cost.
- `probe` *(boolean, default `false`)*: Live-query local engines (`/v1/models`, Ollama `/api/tags`, llama.cpp `/props`, ComfyUI).
- `include_virtual` *(boolean, default `true`)*, `timeout_ms` *(number, `500`–`15000`, default `3000`)*.

### `eluvix_run_eval`
Execute a Golden Routing & Security Regression Eval Suite against the active config.
- `suite_id` *(string)*: `"sovereign-safety-and-tiering"`, `"vendor-alias-and-multimodal"`, or `"paperclip-org-governance"`.
- `mode` *(`"dry-run"` | `"live"`, default `"dry-run"` = `$0.00`)*.

Example (`call_mcp_tool`):
```json
{
  "ServerName": "eluvix_eluvix",
  "ToolName": "eluvix_route_chat",
  "Arguments": {
    "model": "eluvix/code-specialist",
    "system": "Return concise Unified Diff patches only.",
    "prompt": "Write a Vitest unit test for parseNeuralGuardVerdict.",
    "temperature": 0.1
  }
}
```

---

## 2. Privacy & Prompt Injection Firewall

### `eluvix_privacy_scrub`
Scan text via PrivacyGuard (API keys, emails, SSNs, credit cards, IPs, phones, custom regexes) and PromptGuard heuristics.
- `text` *(string, required)*
- `redaction_style` *(`"token"` | `"asterisk"` | `"hash"`)*
- `check_injection` *(boolean, default `true`)*
- `whitelist` *(string[])*

Check the JSON response fields `safe_for_cloud`, `injection_detected`, `pii_types`, and use `scrubbed_text` externally.

---

## 3. Local Media, Speech, Embeddings & Reranking

### `eluvix_generate_media`
Synthesize images, videos, or 3D meshes via ComfyUI (`flux-txt2img`, `sdxl-txt2img`, `wan21-txt2vid`, `hunyuan3d-mesh`) with Cooperative GPU VRAM Arbitration.
- `prompt` *(string, required)*, `negative_prompt` *(string)*, `size` *(string, e.g. `"1024x1024"`)*.
- `n` *(integer `1`–`4`, default `1`)*, `steps`, `cfg`, `seed`, `quality` *(`"standard"` | `"hd"`)*, `model`.
- **Stdio sandbox I/O (`allowLocalFileIo: true`)**: Pass `output_dir` (or `output_path` when `n: 1`) relative to or inside `$ELUVIX_MCP_MEDIA_DIR` / `$XDG_DATA_HOME/eluvix/mcp-media`, plus `include_inline_image` *(boolean)* if needed. Do **not** pass `output_dir`/`output_path` over remote Streamable-HTTP (`allowLocalFileIo: false`).

### `eluvix_transcribe_or_speak`
Speech-to-Text (`mode: "transcribe"`) or Text-to-Speech (`mode: "speak"`) via Speaches / Whisper / Kokoro / Piper.
- `mode` *(`"speak"` | `"transcribe"`, required)*
- For `"speak"`: `text`, `voice` *(default `"af_heart"`)*, `output_path` / `output_dir` *(stdio only)*, `filename`, `model`.
- For `"transcribe"`: prefer `audio_path` *(stdio only; `.wav`, `.mp3`, `.m4a`, `.ogg`, `.flac`, `.webm`, max 25 MiB)* over `audio_base64`, plus optional `language` *(ISO-639-1)* and `model`.

### `eluvix_embeddings`
- `input` *(string | string[], required)*, `model` *(default `"auto"`)*, `dimensions` *(integer >= 1, Matryoshka pinning)*.

### `eluvix_rerank`
- `query` *(string, required)*, `documents` *(string[], required)*, `model`, `top_n` *(integer >= 1)*.

---

## 4. T5-Gated Sovereign & Multica Memory

### `eluvix_memory_query` *(usually eager)*
Recall user-scoped semantic and BM25 memories.
- `query` *(string, required)*, `top_k` *(number, default `5`)*.

### `eluvix_memory_store`
Persist durable user-scoped facts, preferences, or architectural notes (`L0` | `L1` | `L2`, default `"L1"`). Runs forced-strength T5 response guard: injections fail closed, PII is redacted before writing.
- `content` *(string, required)*, `level` *(`"L0"` | `"L1"` | `"L2"`)*.

### `eluvix_multica_memory_store`
Persist Multica run memories stamped with provenance (`issue_key`, `run_id`, `agent`). Both content and provenance fields pass the forced T5 gate.
- `content` *(string, required)*, `issue_key` *(string, required, e.g. `"MUL-123"`)*, `run_id` *(string)*, `agent` *(string, default `"unassigned"`)*, `level` *(`"L0"` | `"L1"` | `"L2"`)*.

---

## 5. Telemetry & Switchyard Planning (`switchyard_*`)

### `eluvix_cluster_telemetry`
Inspect VRAM arbiter stats, user-scoped rolling cloud spend, Bandit arm count, egress policy, and upstream list.
- `window_hours` *(number `1`–`720`, default `24`)*.

### `switchyard_capabilities`
Arguments: `{}`. Returns upstream fleet capabilities, local vs cloud egress, circuit-breaker health, cost/1k, and Paperclip virtual models.

### `switchyard_classify_task`
- `title` *(string, required)*, `description`, `priority` *(`"critical"` | `"high"` | `"medium"` | `"low"`)*, `labels` *(string[])*.

### `switchyard_explain_route`
- `prompt` *(string, required)*, `model`, `priority`, `sensitivity` *(`"public"` | `"internal"` | `"confidential"`)*.

### `switchyard_recommend_assignee`
Rank candidate agents by capability, cost, latency, load, and sensitivity.
- `task` *(object, required; `{ title, description?, priority?, labels?, sensitivity? }`)*
- `candidates` *(array, required; items with `{ id, name, role?, title?, capabilities?, adapterType?, model?, status?, budgetMonthlyCents?, spentMonthlyCents?, openIssueCount?, egressPolicy?, supportedModalities?, maxTier?, isEluvixAuto? }`)*
- `topN` *(number)*

---

## 5b. Secretary Mode 2.0 Tools

### `eluvix_secretary_briefing`
Compose the executive briefing (`progress`, `delegated-work`, `calendar`, `approvals`). Defaults to `peek: true` (non-destructive).
- `peek` *(boolean, default `true`)*, `timezone` *(string, IANA)*, `since` *(string, ISO-8601)*.

### `eluvix_secretary_calendar`
List events, create a local calendar event, detect scheduling conflicts, find free workday slots, or trigger CalDAV / `.ics` synchronization.
- `action` *(`"list"` | `"create"` | `"sync"` | `"conflicts"` | `"free_slots"`, required)*, `from`, `to`, `title`, `startsAt`, `endsAt`, `location`, `direction` *(`"pull"` | `"bidirectional"`)*, `durationMinutes`, `timezone`.

### `eluvix_secretary_reminders`
List, create (with optional recurrence: `daily`, `weekdays`, `weekly`, `monthly`), complete, or snooze reminders.
- `action` *(`"list"` | `"create"` | `"complete"` | `"snooze"`, required)*, `id`, `title`, `dueAt`, `recurrence`, `minutes`, `status`.

### `eluvix_secretary_approvals`
List pending/decided approvals or propose a new payload-hashed approval for human review (cannot bypass tap-to-approve).
- `action` *(`"list"` | `"propose"`, required)*, `status`, `kind`, `title`, `payload`.

### `eluvix_secretary_memory`
Secretary memory core, propose-only: propose a semantic candidate or procedural rule for tap promotion, list the promotion queue or debrief backlog, or run deterministic extraction. Decide/promote/forget are tap-only REST actions and deliberately have no MCP tool.
- `action` *(`"propose-candidate"` | `"propose-rule"` | `"list-candidates"` | `"list-debrief"` | `"extract"`, required)*, `scope`, `subject`, `predicate`, `object`, `confidence`, `ruleKey`, `ruleText`.

---

## 6. Read-Only MCP Resources & URI Templates (`2025-06-18`)

Use `list_resources` / `read_resource` instead of spending LLM tokens to inspect router state:

| Resource URI | Returned JSON Payload |
| :--- | :--- |
| `eluvix://topology/upstreams` | Sanitized upstream list (`apiKey` removed, `hasApiKey` boolean preserved) |
| `eluvix://telemetry/vram-arbiter` | Cooperative Ollama/ComfyUI eviction counters + active workloads + host telemetry |
| `eluvix://telemetry/bandit-arms` | Contextual Thompson Bandit `alpha`/`beta` posteriors & EWMA TTFT per complexity tier |
| `eluvix://telemetry/cluster` | Egress policy, strategy, 24h rolling spend USD, upstream count, VRAM arbiter, Bandit count |
| `eluvix://observability/spend` | User-scoped 24h and 30d rolling USD spend + Switchyard `maxCostPerRequest` & `maxDailySpendUsd` |
| `eluvix://config/topology` | Full `RouterConfig` snapshot with `apiKey`, `webhookSecret`, `bearerToken`, and passwords redacted to `[REDACTED]` |
| `eluvix://briefing/latest` | Non-destructive (`peek`) Secretary Mode 2.0 executive briefing snapshot |

### Dynamic Resource Template (`resources/templates/list`)
- `eluvix://route-explain/{prompt}` — Pass a URL-encoded prompt to `read_resource` (e.g., `read_resource({ ServerName: "eluvix_eluvix", Uri: "eluvix://route-explain/Write%20a%20Rust%20parser" })`) for an immediate `$0.00` Switchyard `explainRoute` trace.
- Bidirectional server-to-client `sampling/createMessage` payloads are also supported via `@eluvixos/router-core`'s `buildMcpSamplingRequest`.
