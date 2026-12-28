# Eluvix Plugin for Google Antigravity

This directory packages **Eluvix** as a native [Google Antigravity](https://antigravity.google/docs/plugins) plugin containing:

- `plugin.json` — plugin metadata and starter prompts
- `mcp_config.json` — MCP `2025-06-18` server wiring via `agy-node` with eager registration for core tools
- `scripts/eluvix-mcp-launcher.mjs` — portable symlink-aware launcher resolving `packages/router-core/dist/mcp-stdio.js`
- `skills/eluvix/SKILL.md` & `skills/eluvix/references/*.md` — progressive-disclosure guide covering Antigravity usage (`eluvix_eluvix` vs `eluvix`, eager vs lazy `call_mcp_tool`), all 17 Eluvix MCP tools, 6 sanitized `eluvix://` resources + `eluvix://route-explain/{prompt}` template, and gateway/hardware tuning (`vllm` HBM+NVRAM, `llamacpp`, `.safetensors` inspector)

## Quick Install

1. Build `@eluvixos/router-core` from the monorepo root:

   ```bash
   pnpm --filter @eluvixos/router-core build
   ```

2. Symlink the plugin into your global Antigravity plugin directory (`~/.gemini/config/plugins/eluvix`):

   ```bash
   node scripts/install-antigravity-plugin.mjs
   ```

3. Restart or refresh Antigravity (**Additional Options (...) > MCP Servers**).

## Optional: Connect Through Live Gateway (`:3588`)

By default, the plugin spawns an in-process stdio MCP server backed by `~/.config/eluvix/config.json` and SQLite WAL storage (supporting sandboxed `output_path` / `output_dir` media & TTS output and local `audio_path` transcription).

If you run the Next.js gateway on port `3588` and want shared in-memory GPU VRAM arbitration (`Ollama <-> ComfyUI`) and circuit breakers:

- Mint an `mcp`-scoped API key (`elx_...`) in **Configurator > Keys** (or `/api/v1/keys`).
- Either add `--remote http://127.0.0.1:3588/api/v1/mcp --fallback-local` and `ELUVIX_API_KEY` to `mcp_config.json`, or configure a remote Streamable-HTTP entry in `~/.gemini/config/mcp_config.json`:

  ```json
  {
    "mcpServers": {
      "eluvix": {
        "serverUrl": "http://127.0.0.1:3588/api/v1/mcp",
        "headers": {
          "Authorization": "Bearer elx_<your_mcp_key>"
        }
      }
    }
  }
  ```

  > Always use `http://127.0.0.1:3588` (not `https://localhost:3588`), because Next.js custom `server.mjs` redirects `localhost` to `127.0.0.1` via HTTP `301`, which strips `POST` bodies and `Authorization` headers.
