# Eluvix Gateway Administration, Checkpoints & Hardware Tuning

Read this reference when installing or debugging the Antigravity plugin, authenticating to the Next.js (`:3588`) or Desktop (`:3001`) REST APIs, inspecting local `.safetensors` checkpoints, or tuning `vllm`, `llamacpp`, `neuralClassifier`, and ETTC routing.

---

## 1. Plugin Installation & Live Gateway Bridging

```bash
# Inside the Eluvix repository root:
pnpm --filter @eluvixos/router-core build
node scripts/install-antigravity-plugin.mjs
```

- **Default stdio (`agy-node`)**: Reads `~/.config/eluvix/config.json` (hot-reloaded by `mtimeMs`), shares `~/.local/share/eluvix/eluvix.db`, and allows sandboxed stdio file I/O (`output_dir`, `output_path`, `audio_path`).
- **Hybrid `--remote` Bridge** *(recommended whenever the Next.js gateway is running)*: Launch with `--remote http://127.0.0.1:3588/api/v1/mcp --fallback-local` and `ELUVIX_API_KEY=elx_<mcp_key>` so MCP calls share in-process `Ollama <-> ComfyUI` VRAM arbitration and circuit breakers with the `:3588` gateway.
- **Direct Streamable-HTTP**: Target `http://127.0.0.1:3588/api/v1/mcp` (or `https://127.0.0.1:3588/api/v1/mcp` with mkcert CA). Do **not** use `https://localhost:3588`: `server.mjs` redirects `localhost` to `127.0.0.1` via HTTP `301`, dropping `POST` bodies and `Authorization` headers.

---

## 2. REST Authentication & TLS Rules

- **Master Admin Password**: Stored in `~/.config/eluvix/auth.json` (`0o600`, or `ADMIN_PASSWORD` env var). Never send a Bearer token over plaintext HTTP across non-loopback links; for TLS on loopback use `NODE_EXTRA_CA_CERTS="$HOME/.local/share/mkcert/rootCA.pem"` against `https://127.0.0.1:3588`.
- **Scoped Named API Keys (`POST /api/v1/keys`)**: Mint least-privilege `elx_...` keys scoped cleanly (`chat`, `mcp`, `embeddings`, `audio`, `images`, `metrics`, `paperclip`) rather than distributing the master admin password to harnesses.
- **Desktop Daemon (`:3001`) Split Tokens**: `~/.config/eluvix/desktop-token` (`chat` + read-only discovery only; receives `403` on admin routes) vs `~/.config/eluvix/desktop-admin-token` (required for `/v1/config`, `/v1/vllm/inspect-checkpoint`, `/v1/keys`, `/v1/export`, `/v1/mcp`).

---

## 3. Topology Reads/Writes & Key Response Headers

- **Inspect Config**: `GET /api/v1/config` (returns secrets redacted with `*Configured` flags).
- **Authoritative Update**: `POST /api/v1/config?authoritative=1` replaces the active topology atomically without downtime (or sends a partial patch that preserves redacted secrets). Wait/verify by calling `POST /api/v1/detect-models` or reading `eluvix://topology/upstreams`.
- **Switchyard & Guard Telemetry Headers**:
  - `x-eluvix-upstream`, `x-eluvix-remote-upstream` (remote engine behind a federated `type: "eluvix"` GPU peer), `x-eluvix-model`, `x-eluvix-ttft-ms`, `x-eluvix-itl-ms`
  - `x-eluvix-ettc-ms`: Expected Time-to-Completion predicted from EWMA TTFT, decode tok/s, and `<think>` reasoning-token amplification when `switchyard.ettcRouting: true`.
  - `x-eluvix-kv-radix-hit-ratio`: Partial prefix hit ratio (`0.25`–`1.0`) when `switchyard.kvPrefixAffinity: true` matches via `PrefixRadixTree` (`256`-char / ~64-token blocks).
  - `x-eluvix-neural-guard`: Verdict from `promptGuard.neuralClassifier` (`safe`, `controversial`, `warn`, `blocked`, `output-blocked`, `error-open`, `error-closed`).
  - `x-eluvix-engine-load`: Live queue depth and KV occupancy from local Prometheus `/metrics` or llama.cpp `/slots`.

---

## 4. Hardware Co-Design, vLLM, llama.cpp & Safety Sidecars

### A. Zero-VRAM `.safetensors` Checkpoint Inspector (`POST /api/v1/vllm/inspect-checkpoint`)
Admin-only endpoint (mirrored on Desktop at `POST /v1/vllm/inspect-checkpoint`). Reads only the 8-byte uint64 header length, JSON tensor headers, and `config.json` (zero weights allocated in RAM or GPU):
```json
{ "checkpointDir": "/mnt/models/Qwen3-Coder-Next-NVFP4", "availableVramGb": 96 }
```
Returns per-dtype (`BF16`, `F8_E4M3`, `U8`) and per-component (`routed_experts`, `ple_ngram`, `embed_lm_head`, `attn_shared_norms`) GiB footprints plus recommended `--cpu-offload-params` and ARM64 `64K` `block_size: 64`.

### B. `recipes.vllm.ai` & vLLM V1 HBM + NVRAM Offloading
- Resolve hardware-tuned launch commands with `GET /api/v1/vllm/recipes?q=...` and `POST /api/v1/vllm/recipes/resolve`.
- Configure `upstream.vllmOffload` (`TieringOffloadingSpec`, `CPUOffloadingSpec`, `FSOffloadingSpec`, or `LMCacheConnectorV1`) cleanly:
  - On `64K`-page ARM64 hosts (e.g., Grace Hopper GH200), set `kvOffload.blockSize: 64` with `CPUOffloadingSpec` when using NVFP4 KV cache so `SharedOffloadRegion` chunks exceed `65,536 B` and avoid `/dev/shm` page-padding waste.
  - Use `specName: "FSOffloadingSpec"` with `gdsBackend: "gds"` for direct `cuFile` GPUDirect Storage to NVMe.
  - Keep offload paths (`nvramMountPath`) on real NVMe/ext4/xfs mounts rather than `/tmp` `/overlay` mounts (`isOverlayFsMount`).
  - Prefer UVA `--cpu-offload-gb` + `--cpu-offload-params experts` over large KV cache CPU pools when unified memory / NVLink-C2C is available.

### C. First-Class `llama.cpp` Engine (`type: "llamacpp"`, Default `:8081`)
- Configures `llama-server` flags (`ctxSize`, `nGpuLayers`, `parallelSlots`, `flashAttn`, `cacheTypeK`/`cacheTypeV`, `continuousBatching`, `speculativeDraftModel`, `splitMode`, `numaStrategy`) at `$0.00` local cost.
- Polls `/slots` for busy vs total slot occupancy and discovers GGUF models from `/v1/models` and `/props`.

### D. Neural Classifier Sidecar (`promptGuard.neuralClassifier`)
Point `promptGuard.neuralClassifier` at a small local vLLM/llama.cpp sidecar (e.g. `Qwen/Qwen3Guard-Gen-4B` or `Llama-Guard`) with `timeoutMs`, `failClosed`, `blockControversial`, and `checkOutput`. Nested sidecar requests automatically increment `x-eluvix-hops`. *(Audit rule: keep `promptGuard.mode` omitted or `'heuristic'`; configure neural sidecars solely under `promptGuard.neuralClassifier`.)*

### E. Remote Eluvix GPU Peer Federation (`type: "eluvix"`, Default `:3588`)
When running Eluvix on a CPU-only host (such as `axonwall`), add an upstream with `type: "eluvix"` pointing at a second Eluvix instance on a GPU machine (`https://<gpu-ip>:3588` or Desktop `:3001`) with an `elx_...` API key (or `eluvixPeer.authMode: "desktop-token"`). Use `POST /api/v1/detect-models` with `"probeTls": true` to pin `eluvixPeer.tlsFingerprintSha256` (pre-verified before sending `Authorization` headers), or `eluvixPeer.allowSelfSignedLan: true` on RFC1918 LAN / Tailscale (`100.64.0.0/10`). Cycle protection is enforced automatically via `x-eluvix-peer-chain`.

---

## 5. Golden Evals & Prometheus Metrics

- **CLI Eval Runner**: `npx eluvix-eval run suite.json`
- **Prometheus Metrics (`GET /api/v1/metrics`, requires `metrics` scope or admin)**: Emits per-user request/token/TTFT/ITL gauges, `eluvix_rolling_24h_spend_usd`, `eluvix_vram_evictions_total`, `eluvix_host_shmem_mib`, `eluvix_host_mem_available_mib`, and `eluvix_gpu_power_watts` (`nvidia-smi`).
