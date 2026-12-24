---
name: eluvix
description: >-
  Route subtasks to $0.00 local engines (vLLM, llama.cpp, Ollama, RamaLama, Lemonade, LiteRT-LM)
  or Switchyard virtual tiers; dry-run route traces and Golden Evals; scrub PII and
  screen prompt injections before cloud calls; synthesize local ComfyUI media,
  Whisper/Kokoro speech, embeddings, and reranking; query or store T5-gated sovereign
  and Multica memories; or configure an Eluvix gateway, inspect .safetensors checkpoints,
  and tune HBM/NVRAM offloading.
---

# Eluvix Sovereign AI OS

Use Eluvix from Antigravity to offload work onto `$0.00` local models, verify routing decisions before spending cloud tokens, sanitize text before external egress, run local media/audio synthesis, and manage user-scoped sovereign memory.

## 1. Calling Eluvix MCP in Antigravity

- **Server name**: Antigravity mounts the bundled plugin as `eluvix_eluvix` (or `eluvix` if registered manually in `~/.gemini/config/mcp_config.json`). Confirm the exact key in your active `<mcp_servers>` list.
- **Eager tools**: Call eager tools directly by their full MCP name (e.g., `mcp_eluvix_eluvix_eluvix_explain_route` and `mcp_eluvix_eluvix_eluvix_memory_query`).
- **Lazy tools**: Before calling any lazy tool, read its schema file at `<appDataDir>/mcp/<serverName>/<toolName>.json`, then invoke `call_mcp_tool({ ServerName, ToolName, Arguments })`.
- **Zero-cost inspection**: Call `list_resources({ ServerName })` and `read_resource({ ServerName, Uri })` to inspect upstream health, VRAM leases, Bandit posteriors, rolling spend, redacted config, or the `eluvix://route-explain/{prompt}` template at `$0.00` cost.

## 2. Core Workflows

### A. Offload Subtasks & Maximize KV-Cache Reuse (`$0.00` Local First)
1. For uncertain routing or budget-sensitive tasks, dry-run first with `eluvix_explain_route` (or `read_resource` on `eluvix://route-explain/<encoded-prompt>`).
   - *Done when*: `chosenUpstreamId`, modality, and egress policy match expectations before inference runs.
2. Dispatch via `eluvix_route_chat` using `model: "auto"` (or virtual tiers `eluvix/fast-local`, `eluvix/code-specialist`, `eluvix/heavy-reasoning`, `eluvix/frontier-verified`).
3. Keep static system prompts and shared repository context stable in leading messages (`>= 256` chars / ~64 tokens) so `PrefixRadixTree` and PagedAttention/RadixAttention reuse KV blocks (`x-eluvix-kv-radix-hit-ratio`). When sending direct OpenAI-compatible HTTP calls for non-reasoning subtasks, pass `reasoning_effort: "none"` so Eluvix sets `chat_template_kwargs.enable_thinking = false` on vLLM/SGLang and avoids hidden `<think>` amplification.

### B. Scrub PII & Screen Injections Before External Calls
1. Pass workspace snippets, logs, or untrusted text through `eluvix_privacy_scrub` (`check_injection: true` default) before sending to cloud APIs or tools.
   - *Done when*: `safe_for_cloud === true` and `injection_detected === false`, then forward `scrubbed_text` only.

### C. Synthesize Local Media & Speech Without Base64 Bloat
1. **Images / Video / 3D (`eluvix_generate_media`)**: On local `stdio`, always pass `output_dir` (or `output_path` when `n: 1`) so artifacts land inside `$ELUVIX_MCP_MEDIA_DIR` (or `$XDG_DATA_HOME/eluvix/mcp-media`) and compact file paths return cleanly.
2. **STT / TTS (`eluvix_transcribe_or_speak`)**: On local `stdio`, pass `audio_path` for `mode: "transcribe"` and `output_path` or `output_dir` for `mode: "speak"`. Over remote Streamable-HTTP (`allowLocalFileIo: false`), omit local path fields and use `audio_base64` / inline outputs instead.
   - *Done when*: returned media/audio path exists in the sandbox (or inline block is returned over HTTP).

### D. Query & Persist T5-Gated Sovereign Memory
1. Recall relevant user-scoped context at task start with `eluvix_memory_query`.
2. Persist durable architectural decisions or preferences via `eluvix_memory_store`, or `eluvix_multica_memory_store` (`issue_key` required; optional `run_id`, `agent`). Every write passes the forced T5 gate: prompt injections fail closed and PII is redacted before storage. Secretary memory candidates/rules are proposed via `eluvix_secretary_memory` (propose-only; promotion and forget are tap-only and have no MCP tool).

### E. Gateway Administration, Checkpoints & Hardware Tuning
Eluvix MCP intentionally exposes **zero admin or config-mutation tools**. For gateway installation, `POST /api/v1/config?authoritative=1`, zero-VRAM `.safetensors` inspection, `recipes.vllm.ai`, vLLM HBM+NVRAM offloading (`blockSize: 64`, `FSOffloadingSpec` GDS), `llama.cpp`, Neural Guard sidecars, or Prometheus telemetry, read [references/gateway-admin-and-hardware.md](./references/gateway-admin-and-hardware.md).

## 3. Reference Guides (Progressive Disclosure)

- **All 17 MCP Tools, 6 Resources & URI Template**: Read [references/mcp-tools-and-resources.md](./references/mcp-tools-and-resources.md) when invoking lazy tools (`eluvix_route_chat`, `eluvix_generate_media`, `switchyard_*`, etc.) or reading `eluvix://` resources.
- **Gateway API, Auth, Checkpoints & Hardware Tuning**: Read [references/gateway-admin-and-hardware.md](./references/gateway-admin-and-hardware.md) when debugging `:3588`/`:3001`, inspecting local models/checkpoints, or configuring `vllm`, `llamacpp`, `neuralClassifier`, or evals.

## 4. Non-Obvious Gotchas

- **`127.0.0.1:3588` vs `localhost:3588`**: Always use `127.0.0.1:3588` instead of `localhost:3588`. Next.js `server.mjs` redirects `localhost` via HTTP `301`, which strips `POST` bodies and `Authorization` headers. Send `Authorization: Bearer ...` only over `https://127.0.0.1:3588` (with `NODE_EXTRA_CA_CERTS="$HOME/.local/share/mkcert/rootCA.pem"` for mkcert TLS), or restrict plain `http://127.0.0.1:3588` to same-host loopback calls that carry no token over untrusted hops.
- **Recursion Firewall (`hops >= 2`)**: Never route `eluvix_route_chat` back into an `antigravity` CLI upstream from inside Antigravity; `ELUVIX_HOPS` / `x-eluvix-hops >= 2` rejects the loop with `max_hops_exceeded` (`429`).
- **Shared VRAM Arbitration (`Ollama <-> ComfyUI`)**: Standalone `stdio` cannot see in-flight web gateway streams. If you run the `:3588` gateway alongside Antigravity, launch MCP with `--remote http://127.0.0.1:3588/api/v1/mcp --fallback-local` and an `mcp`-scoped `ELUVIX_API_KEY`.
