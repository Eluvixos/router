# MemPalace memory provider — prototype (local only, NOT pushed)

Status: prototype for review. Local changes only, on top of main `ee99b86` (PR #73 merged as `8755d35`; PRs #69 and #72 also in main).
No GitHub push, no PR, nothing merged.

## What was built

A new swappable memory provider behind the existing `ContextProvider`
interface — same pattern as mem0 / claudemem / graphiti. One more
provider, not a rewrite of the memory system.

| File | Change |
| --- | --- |
| `packages/router-core/src/context/mempalace.ts` | **New.** `MemPalaceContextProvider` (id `mempalace`), plus exported pure helpers `mempalaceWingForScope`, `mempalaceRoomForScope`, `mempalaceSlug`, `resolveMemPalaceEndpoint`. Minimal MCP Streamable-HTTP JSON-RPC client in-file: `initialize` handshake (protocol `2025-06-18`), `Mcp-Session-Id` capture, `notifications/initialized`, then `tools/call`. Parses both plain-JSON and SSE (`text/event-stream` `data:`) responses, mirroring `mcp-stdio.ts`. One re-handshake + retry on a 404 session expiry. |
| `packages/router-core/src/context/types.ts` | `'mempalace'` added to `MemoryProviderType`; `MemoryConfig.mempalace?: { wing?, room? }` added. |
| `packages/router-core/src/context/index.ts` | Exported `mempalace.js` from the context barrel; wired into `createContextProvider()`. No new package subpath export was needed (context is re-exported from the router-core root). |
| `packages/router-core/src/__tests__/mempalace-provider.test.ts` | **New.** 17 tests against a stub MCP hub on 127.0.0.1 (see below). |
| `apps/nextjs/src/components/routing-editor/nodes/MemoryNode.tsx` | MemPalace added to the provider dropdown, default endpoint `http://127.0.0.1:8765/mcp`, subtitle list updated. |
| `apps/nextjs/src/lib/router.ts` | `'mempalace'` added to both `memory.provider` validation lists (repair + strict). Found by grepping for the provider list — the compiler (`compiler.ts`) and the memory API route pass the provider through generically, so they needed no change. |
| `apps/nextjs/src/app/docs/docs-data.ts` | Memory section: 8 → 9 providers, MemPalace row with hub command + default endpoint. |
| `docker/compose/memory.yml` | MemPalace service added (profile `memory`/`all`, `ghcr.io/mempalace/mempalace:latest`, loopback `127.0.0.1:8765`, named `mempalace-data` volume at `/data`, `/healthz` healthcheck, token from repo-root `.env` with fail-fast `${...:?}`); header carve-out noting it is real persistent memory, unlike the sims. Default Chroma backend, no Qdrant. |
| `.env.example` | `MEMPALACE_MCP_HTTP_TOKEN` (generate with `openssl rand -hex 32`) and `MEMPALACE_PORT=8765` entries, placeholders only. |
| `k8s/mempalace/` | Plain k3s manifests + README: `namespace.yaml` (`eluvix`), `secret.yaml` (placeholder only), `pvc.yaml` (10Gi RWO, `local-path`), `deployment.yaml` (replicas 1, Recreate, uid 1000, `/healthz` probes), `service.yaml` (ClusterIP 8765), `ingress.yaml.example` (TLS, not applied by default), `README.md` (apply order, token, health, in-cluster endpoint). |

## How it works

- **Transport:** MCP Streamable HTTP to a local hub. Default endpoint
  `http://127.0.0.1:8765/mcp` (config endpoint, else `MEMPALACE_ENDPOINT`).
  Bearer token from `config.apiKey` (via `resolveUpstreamSecretSync`),
  else `MEMPALACE_API_KEY` / `MEMPALACE_MCP_HTTP_TOKEN`.
- **Tools:** `mempalace_status` (health), `mempalace_search`
  (`{query, wing, limit: 8}`), `mempalace_add_drawer`
  (`{wing, room, content, source_file, added_by}`).
- **Wings = isolation.** MemPalace has no per-user RBAC, so the default
  wing is per-user-per-context: `eluvix-<user>-<context>` where context
  is `agentId`, else `personaId`, else `shared` (e.g.
  `eluvix-alice-secretary`). Room is the session slug, else `general`.
  Recall is wing-scoped server-side AND re-checked client-side (H-9
  pattern: foreign-wing results dropped, count logged, never content).
  `MemoryConfig.mempalace.wing` is a deliberate shared-wing opt-in.
- **recall():** fail-fast, throws on non-OK / MCP error (like mem0).
  Budget truncation like mem0 (token estimate `len/4`, first block
  sliced if over budget).
- **remember():** files the turn verbatim, labelled
  (`User: …\nAssistant: …`), `source_file: eluvix:<userId>`,
  `added_by: eluvix`. Fail-open with `console.warn` on rejection
  (mem0 B-L2 pattern), never throws.
- **health():** `mempalace_status` via tools/call, 2s timeout, guidance
  logged once per outage.
- **Endpoint safety:** constructor calls `assertProviderEndpointAllowed`
  (H-9/M-18) — remote plain-HTTP fails fast; loopback HTTP and HTTPS ok.

## How to try it live

```bash
uv tool install mempalace
mempalace serve --host 127.0.0.1 --port 8765
# The hub requires a bearer token on every bind, loopback included.
# It prints the token file path at startup (stored 0600 at
# ~/.mempalace/server/<key>/token) — read it and export it:
#   export MEMPALACE_MCP_HTTP_TOKEN=$(cat ~/.mempalace/server/<key>/token)
# or set the provider apiKey to the same token. Without it the hub
# answers 401.
```

Then in the Eluvix Visual Node Routing Editor (`/editor`), add a
Memory node, pick **MemPalace (:8765)**, and route chat through it — or
set `memory: { provider: 'mempalace' }` in config. `health()` will
report false with the `mempalace serve` hint until the hub is up.

## Deployment (Compose / k3s)

The local `mempalace serve` command above is the quickest way to try
it. For a repeatable setup there are two deployment files, both using
the default Chroma backend (no Qdrant — that is an optional follow-up)
and the image `ghcr.io/mempalace/mempalace:latest` (unpinned in this
prototype; pin a tag/digest before production use).

### Docker Compose

MemPalace is a service in `docker/compose/memory.yml` (profile
`memory`/`all`, included by the root `docker-compose.yml`), with a
carve-out in that file's header: unlike the sims there, it is real
persistent memory and mounts the named `mempalace-data` volume at
`/data`. Loopback-only port `127.0.0.1:8765`, `/healthz` healthcheck
(python urllib, upstream's own check), `restart: unless-stopped`.

```bash
cp .env.example .env   # then set MEMPALACE_MCP_HTTP_TOKEN in .env
# generate a token with: openssl rand -hex 32
docker compose --profile memory up -d mempalace
curl http://127.0.0.1:8765/healthz   # -> ok
```

The provider's default endpoint `http://127.0.0.1:8765/mcp` already
matches this setup. The provider needs the same token as its `apiKey`
(or `MEMPALACE_MCP_HTTP_TOKEN` env). Compose fails fast if the token
is unset — never commit a real `.env`.

### k3s

Plain manifests in `k8s/mempalace/` (see its README for full detail):
namespace `eluvix`, 10Gi `ReadWriteOnce` PVC (`local-path`), Secret,
Deployment, ClusterIP Service. Apply order: namespace → PVC → token
(create the Secret with `kubectl create secret generic mempalace-token
--from-file=token=...`, do not apply `secret.yaml` with its placeholder)
→ deployment → service.

```bash
kubectl apply -f k8s/mempalace/namespace.yaml
kubectl apply -f k8s/mempalace/pvc.yaml
kubectl apply -f k8s/mempalace/deployment.yaml
kubectl apply -f k8s/mempalace/service.yaml
kubectl -n eluvix port-forward svc/mempalace 8765:8765
curl http://127.0.0.1:8765/healthz   # -> ok
```

Rules: **replicas stay 1** (one hub owns the palace; RWO PVC, no
multi-writer coordination), **Service stays ClusterIP** (never expose
8765 directly — external access only via the TLS Ingress example in
`ingress.yaml.example` or a private tunnel such as Tailscale).
In-cluster Eluvix reaches it at `http://mempalace:8765/mcp` — set the
provider endpoint to that explicitly; it does not default to it.

## Verification (this VM)

- `TMPDIR=$HOME/tmp pnpm --filter @eluvixos/router-core build` — pass (`tsc`, clean).
- `TMPDIR=$HOME/tmp pnpm --filter @eluvixos/router-core test` — **880 passed, 1 skipped, 75 test files, 0 failures** (includes the 17 new MemPalace tests).
- `TMPDIR=$HOME/tmp pnpm --filter nextjs test` — **326 passed, 37 test files, 0 failures**.
- No `nextjs build` / desktop / githubio build was run (out of scope for a provider prototype; the touched Next.js files are covered by the unit suite above).

## NOT verified — say so plainly

- **No live MemPalace hub was available in this VM**, so the provider
  has never talked to a real `mempalace serve` instance — no live
  remember → recall round-trip has run. All 17 tests run against a
  stub MCP hub (node:http on 127.0.0.1) that mimics the handshake,
  session header, plain-JSON and SSE tools/call responses. **Run it
  against a real hub before trusting it.** (Note: the VM was also
  memory-constrained when this was checked on 2026-12-21 — ~450MB
  free of 8GB — so installing/running a real hub with its embedding
  model was not attempted there.)

## Verified against the official docs (2026-12-21, no live hub)

Checked against MemPalace's official MCP Tools Reference
(mempalaceofficial.com/reference/mcp-tools.html, 47 tools) and the
Shared Brain / Remote Server guides:

- **Tool names and shapes match the stub exactly.** `mempalace_search`
  takes `{query, limit?, wing?, room?, since?, before?,
  max_distance?}` and returns `{query, filters, results: [{text,
  wing, room, source_file, similarity}]}` — the provider sends
  `{query, wing, limit: 8}` and reads exactly those fields.
  `mempalace_add_drawer` takes `{wing, room, content, source_file?,
  added_by?}` and returns `{success, drawer_id, wing, room}` — the
  provider sends exactly those fields. `mempalace_status` takes no
  parameters and returns `{total_drawers, wings, rooms, protocol,
  aaak_dialect, ...}` — the provider only needs the call to succeed.
- **Endpoint path confirmed:** HTTP clients connect to
  `http://127.0.0.1:8765/mcp` — the provider's default.
- **Bearer token is mandatory, even on loopback** (current docs:
  "The hub requires a bearer token on every bind, loopback
  included"). `mempalace serve` reuses or auto-generates one stored
  0600 at `~/.mempalace/server/<key>/token` and prints the path at
  startup; pass your own with `--token` / `MEMPALACE_MCP_HTTP_TOKEN`.
  The provider already sends `Authorization: Bearer <token>` when
  `config.apiKey` / `MEMPALACE_API_KEY` / `MEMPALACE_MCP_HTTP_TOKEN`
  is set — so for a live try, read the token from the printed path
  first and export it; do not run the provider without it. (An
  older third-party note claiming loopback needs no token conflicts
  with the current official guides and was not relied on.)
- **Duplicate handling confirmed:** `mempalace_add_drawer` dedups —
  identical content (same deterministic drawer ID) is silently
  skipped, and similarity-based duplicate detection is a separate
  `mempalace_check_duplicate` call the provider does not make, so
  near-duplicate turns can still be filed twice. That is consistent
  with the supersession limitation already documented above.

## Open questions

1. **Shared-wing opt-in:** is `MemoryConfig.mempalace.wing` the right
   shape for a deliberately shared wing (e.g. a team palace), or
   should shared wings be a per-persona setting instead?
2. **Supersession:** MemPalace drawers are append-only and never
   supersede — a corrected fact is recalled alongside the old one.
   Graphiti stays the pick for facts that change. Should recall
   prefer the newest drawer, or is that Graphiti's job?
3. **Layers:** MemPalace's own L0–L3 layers (identity / essential
   story / on-demand / deep search) were not mapped onto Eluvix's
   L0/L1/L2 reading tiers in this prototype — recall always uses L1.
   Worth mapping, or keep L1?
4. **Room granularity:** room is currently the raw session id slug.
   For long-lived secretary use, should rooms be per-day / per-topic
   instead of per-session?
