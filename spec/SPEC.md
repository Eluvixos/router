# Eluvix Router (`Eluvixos/router`) — System Specification

> **Governance Notice:** This specification is locked inside `spec/SPEC.md` (symlinked at `SPEC.md`) and verified by `repospec verify` and `repospec lint SPEC.md --strict`. In Code Mode, treat every invariant and worked example below as an immutable contract.

## 1. Purpose & Scope

`Eluvixos/router` implements the sovereign AI Switchyard gateway (`:3588`), tokenomics routing engine, DLP firewall, visual node routing studio (`apps/nextjs`), desktop wrapper (`apps/desktop`), and publishable core library (`packages/router-core`, `@eluvixos/router-core`). It mediates requests between clients, standalone Eluvix Brain (`:3590`), local inference engines, and optional cloud upstreams while enforcing locality ceilings.

## 2. Core Capabilities & Requirements

1. **Switchyard Gateway on `:3588` (`apps/nextjs`, `packages/router-core`)**: Exposes OpenAI-compatible inference, audio, MCP, and eval endpoints on port `3588` (with the dashboard UI reserved on port `3000`). The gateway forwards executive routes to the standalone Eluvix Brain (`ELUVIX_BRAIN_URL`, default `https://127.0.0.1:3590`) and preserves the `x-eluvix-model-ceiling` header. Peer loops pointing back to `localhost:3588` are rejected via `x-eluvix-peer-chain` cycle protection.
2. **Fail-Closed `x-eluvix-model-ceiling: local-only` Enforcement (`packages/router-core/src/index.ts`, `packages/router-core/src/secretary/assembler.ts`)**: When `x-eluvix-model-ceiling: local-only` is active or a secretary manifest enforces `modelCeiling=local-only` (and default config `egressPolicy: 'local-only'`), the router refuses cloud egress. When no compliant local model is available, it responds with `error.code: "local_model_required"`, `error.type: "secretary_scope_denied"`, `secretary.action: "stop-and-ask"`, HTTP `409` (manifest-scoped) or `422` (header-scoped), and echoes `x-eluvix-model-ceiling: local-only`.
3. **Speaches STT & Kokoro TTS Audio Pipeline (`packages/router-core/src/audio.ts`, `packages/router-core/src/forwarders/embeddings-audio.ts`)**:
   - Default STT preset `speaches` targets `http://localhost:8005` using model `Systran/faster-whisper-large-v3-turbo` (`estimatedVramGb: 2.2`). Alternative presets include `whisper-cpp`, `lemonade`, and `openai`.
   - Default TTS preset `kokoro` targets Kokoro-FastAPI 82M Neural TTS at `http://localhost:8880` using model `kokoro`, default voice `af_heart`, and `estimatedVramGb: 0.8` (24 kHz Kokoro-FastAPI audio stream; `sampleRateHz` is configurable on the audio config object alongside formats `mp3`, `wav`, `opus`, `flac`, and `pcm`). Alternative presets include `piper`, `lemonade`, and `openai`.
   - VRAM arbiter (`packages/router-core/src/vram-arbiter.ts`) accounts for `speaches` and `kokoro-tts` upstream footprints during GPU coordination.
4. **`@eluvixos/router-core` Zero-Native-Addon Package Boundary (`packages/router-core/package.json`, `packages/router-core/src/db.ts`)**: `@eluvixos/router-core` ships zero required native binary dependencies (`dependencies` is absent). SQLite persistence attempts built-in Node.js `node:sqlite` (`DatabaseSync`, Node.js `>= 22.8`) first with `PRAGMA journal_mode = WAL;` and `PRAGMA busy_timeout = 5000;`. Native `better-sqlite3` and `ldapts` remain strictly inside `optionalDependencies` as fallback only, preserving portable installation without native compilation toolchains.

## 3. Worked Input/Output Examples

### Example 1: Local-Only Ceiling Refuses Cloud Fallback

**Command / Input:**
```bash
curl -i -s -X POST http://127.0.0.1:3588/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-eluvix-model-ceiling: local-only" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Summarize private notes"}]}'
```
(When no local inference upstream is configured or healthy.)

**Expected Output:**
```json
{
  "error": {
    "message": "Request denied: modelCeiling=local-only requires a local upstream",
    "type": "secretary_scope_denied",
    "code": "local_model_required"
  },
  "secretary": {
    "action": "stop-and-ask",
    "code": "local_model_required"
  }
}
```
HTTP status: `422` (or `409` when scoped by a secretary manifest), response header `x-eluvix-model-ceiling: local-only`.

### Example 2: Verify `@eluvixos/router-core` Zero Required Native Addons

**Command / Input:**
```bash
node -e 'const p=require("./packages/router-core/package.json"); console.log(JSON.stringify({name:p.name,deps:Object.keys(p.dependencies||{}),optional:Object.keys(p.optionalDependencies||{})}))'
```

**Expected Output:**
```json
{"name":"@eluvixos/router-core","deps":[],"optional":["better-sqlite3","ldapts"]}
```
Exit code: `0`.

### Example 3: Invalid `egressPolicy` Configuration Rejected

**Command / Input:**
```bash
curl -s -X POST http://127.0.0.1:3588/api/v1/config \
  -H "Content-Type: application/json" \
  -d '{"egressPolicy":"unbounded"}'
```

**Expected Output:**
Rejected with `ConfigValidationError`: `Invalid configuration: "egressPolicy" must be "local-only" or "allow-egress"`.

## 4. Edge & Error Cases

- Requests specifying `egressPolicy` values outside `"local-only"` or `"allow-egress"` MUST fail validation with `ConfigValidationError` before config persistence.
- Proxy calls from `:3588` to `:3590` when `ELUVIX_BRAIN_URL` is unset MUST fail clearly rather than routing private requests to an external endpoint.
- Audio preset lookups with an unknown backend fall back safely only to local defaults (`speaches` / `kokoro`), never to a paid cloud audio API.
- If `node:sqlite` is unavailable and optional `better-sqlite3` is not installed, `db.ts` throws an explicit initialization error instead of silently dropping writes.
- Running `pnpm --filter @eluvixos/router-core build` and `pnpm --filter @eluvixos/router-core test` exits non-zero on any contract failure.

## 5. Anti-Erosion & Module Boundaries

- Core routing, ceiling enforcement, audio presets, DLP scrubbing, and SQLite access live exclusively in `packages/router-core/src`.
- `apps/nextjs`, `apps/desktop`, and adapters (`packages/opencode-eluvix`, `packages/paperclip-adapter`, `packages/paperclip-plugin`) consume `@eluvixos/router-core` via explicit package `exports` subpaths without adding native addons to `router-core`'s required `dependencies`.
- Target cohesive functions `<= 80` lines (`p95 <= 50` lines) and codebase erosion score `< 0.55`.
