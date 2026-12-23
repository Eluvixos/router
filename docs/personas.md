# Eluvix Personas & Secretary Mode (1.0 → 2.0)

> **Secretary Mode 2.0 is live.** For the complete reference covering `/secretary`, `SecretaryPersonaNode`, `?peek=1`/`?tz=`/`?format=audio` briefings, automatic in-chat tools, bidirectional CalDAV/`.ics` sync, recurring/snoozed reminders, idempotent scheduling, voice safety invariants, diagnostics, MCP tools, and Desktop daemon parity, see **[`apps/githubio/src/app/docs/secretary/page.mdx`](../apps/githubio/src/app/docs/secretary/page.mdx)** (published at `/docs/secretary`) and the offline in-app docs at `/docs` (`secretary-mode`).

Eluvix is growing from a router into distinct personalities with memory.
Phase 1 lands the persona registry, memory scopes, the domain-connector
contract, two read connectors (Paperclip, GitHub), and the secretary
progress report that WatchTalk speaks on the watch.

## Personas

A persona is a bundle, not just a system prompt: identity, TTS voice,
model-tier policy, tool allowlist, memory scopes, budget defaults, and
approval rules. Built-ins:

| Persona   | Default tier        | Tools (allowlist)              | Memory                    | Notes |
|-----------|---------------------|--------------------------------|---------------------------|-------|
| `coder`   | `eluvix/code-specialist` (escalates heavy-reasoning) | multica, paperclip, github, harness | `shared`, `persona:coder` | Merges/deploys/payments need human approval |
| `designer`| `eluvix/heavy-reasoning` (vision-capable; escalates frontier) | image, mockup | `shared`, `persona:designer` | Tools stubbed in Phase 1 (allowlist only) |
| `secretary`| `eluvix/fast-local` | report, calendar, reminders | `shared`, `persona:secretary` | Read-mostly, voice-first, owns the progress report |

Custom personas can be defined in router config (`personas: [...]`);
a custom persona with a built-in id overrides it.

### Selecting a persona

Precedence: explicit request > key-bound persona > none (legacy
behaviour, unchanged for existing callers).

- Chat completions: `persona` field in the request body, or the
  `x-eluvix-persona` header (header wins). Response carries
  `x-eluvix-persona` and `x-eluvix-persona-voice`.
- The persona system prompt is prepended; if the request model is
  absent/`auto`/the configured default, the persona's virtual tier
  model is used. An explicit model is never overridden.
- `GET /api/v1/personas` lists personas the caller may use (system
  prompts are not exposed).

### Key scopes

New `elx_` key scope conventions:

- `persona:<id>` — restricts the key to the listed personas. A key with
  **no** `persona:` entries keeps legacy behaviour (any persona), so
  existing keys keep working. `*` allows all. `persona:*` is *not* a
  wildcard (fail closed).
- `domain:<name>` — grants read access to a memory/report domain
  (`health`, `finance`, `farm`, `grants`, ...).
- `report` — required for API keys calling `POST /api/v1/report`
  (admin/session callers pass).
- A key may also bind a default persona (`persona` field on the key).

Unknown persona ids fail closed (`400 unknown_persona`); a persona the
key is not granted fails with `403 persona_forbidden`.

## Memory scopes

Scope names: `shared`, `persona:<id>`, `domain:<name>`.

- Writes land in the persona partition (`<user>::persona:<id>`).
- Recall merges the persona partition + the shared partition + each
  granted domain partition (`<user>::domain:<name>`), deduped. Other
  personas' partitions and ungranted domains are never queried.
- Attribution rules are unchanged: unattributed facts do not leak into
  a named user's context, and federated inbound traffic still neither
  recalls nor writes memory.
- **Known gap:** enforcement is at partition selection in the router.
  External memory providers receive the partition as their user/scope
  key; provider-internal isolation is only as strong as the provider.

## Domain connectors

```ts
interface DomainConnector {
  id: string;
  domain: string;
  summary(ctx: { userId: string; since?: string | null; signal?: AbortSignal; now?: Date })
    : Promise<ConnectorSummary>;
}

interface ConnectorSummary {
  connectorId: string;
  domain: string;
  status: 'ok' | 'unavailable' | 'error';
  headline: string;      // one spoken sentence
  deltas: string[];      // changes since last report
  blockers: string[];
  nextActions: string[]; // things that need the user
  asOf: string;
  source: string;
  error?: string;
}
```

Rules: per-connector timeout, error isolation (one connector failing
never fails the report — it appears as unavailable/error), outbound
calls through the SSRF-safe pinned fetch, secrets only via SecretRef
resolution (`env:`/`file:`/`bao:`/...), capped response parsing.

Phase 1 connectors (read-only):

- **Paperclip** (`domain: companies`) — companies/goals/issues summary
  from the Paperclip REST API. Config:
  `connectors.paperclip = { baseUrl, apiKey, companyIds? }`.
  `baseUrl` defaults to `http://127.0.0.1:3100`; plain http is allowed
  only for loopback, https required otherwise.
- **GitHub** (`domain: code`) — open PRs/issues per configured repo.
  Config: `connectors.github = { token, repos: ['owner/name', ...] }`.

Unconfigured or unreachable connectors report `unavailable`; they never
throw into the report. Connector credentials are redacted from
`GET /api/v1/config` (SecretRef pointers stay visible) and preserved
across config round-trips.

## Secretary progress report

`POST /api/v1/report` (also `/v1/report` on the desktop server;
admin-token route there). Persona defaults to and must be `secretary`.
Body is optional: `{ persona?, since? }`. `since` omitted uses the
last report time for the user (stored in `report_state`); explicit
`null` forces first-report phrasing.

Response:

```json
{
  "generatedAt": "2026-12-17T20:40:00.000Z",
  "since": "2026-12-16T14:00:00.000Z",
  "firstReport": false,
  "sections": [ /* ConnectorSummary[] */ ],
  "spokenSummary": "Here's where things stand since your last report. ...",
  "needsUser": ["Review 2 ready pull requests in Eluvixrouter/eluvix"]
}
```

Composition is deterministic from connector data — no LLM call.
`spokenSummary` is capped at roughly 30 seconds of speech: one headline
per domain, blockers, and what needs the user (or that nothing does).

## WatchTalk protocol (client changes land in the WatchTalk repo)

- Persona selection: send `x-eluvix-persona: coder|designer|secretary`
  (or `persona` in the chat body). The response's
  `x-eluvix-persona-voice` names the TTS voice profile to speak with,
  so the user knows who answered without looking.
- Progress report: `POST /api/v1/report` with the secretary key
  (`report` + `persona:secretary` scopes), speak `spokenSummary`,
  offer `needsUser` items as follow-ups.
- Approval rule: voice may approve low-risk actions only (file an
  issue, run a report). Merges, payments, and health/finance writes
  are never voice-approved; they go to the phone as a tap-to-approve
  card. Phase 1 implements no voice approval at all.

## Phase 2: secretary delegation (coder/designer via Multica)

`POST /api/v1/delegate` (key needs BOTH `delegate` and
`persona:secretary` scopes; readonly blocked) creates a Multica issue
assigned to the configured coder or designer agent
(`delegation.multica = { serverUrl?, token (SecretRef, mul_ PAT only),
coderAgentId, designerAgentId }`, reusing the existing Multica harness
hardening: `--flag=value` argv, stdin description, PAT in child env
only, `--pr-auto-complete=off`). `GET /api/v1/delegate/:id` returns
queued/running/in_review/blocked/done/failed. A completed run is
`in_review`, never `done` — only a human closing the issue is `done`.
Delegation has no merge/deploy/close surface at all. In-review and
blocked delegations surface in the secretary report's `needsUser`.
Unconfigured Multica fails closed with 503; success is never faked.
Desktop parity: same routes, admin-token.

## Phase 3: domain connectors

Read-only, same contract: **Fitdjinn** (`health` — time-in-range,
weight trend, streaks, estimates only, no medical claims),
**BoltBooks** (`finance` — unpaid/overdue invoices, balance, recent
transactions), **BokBot** (`farm` — flock, eggs, alerts, game state),
**IroncladGrants** (`grants` — active/submitted/pending, deadlines
within 30 days as blockers). Config per connector:
`connectors.<name> = { baseUrl, apiKey (SecretRef), summaryPath? }`,
reading `GET {baseUrl}/api/summary`. No default base URL and no
unauthenticated mode: without both, `unavailable` and no call. http
loopback-only, https otherwise. These summary endpoints are assumed,
not verified — BoltBooks needs a summary endpoint/RPC built on its
side; until then connectors correctly report `unavailable`.

Report sections are gated by `domain:<name>` key scopes; ungranted
domains are omitted entirely. Secretary keys need `domain:companies`,
`domain:code`, and any of `domain:health|finance|farm|grants|projects`
they should report on (`*` grants all; admin/session pass `*`).

## Phase 4: designer tools, OpenProject, briefings

Tool allowlists are enforced on the chat path: with a persona
selected, only allowlist-family tools reach the upstream; unknown
tools are dropped and a forced `tool_choice` naming a denied tool
degrades to auto. No persona = legacy pass-through. Designer:
`image` is real (`POST /api/v1/images/generations`, ComfyUI-backed);
`mockup` is still a stub (no router mockup API). Design
preferences/rejections store in the `persona:designer` memory
partition.

OpenProject (`projects`, read-only) reports open/overdue/due-soon/
blocked work packages: `connectors.openproject = { baseUrl, apiKey,
mirrorEnabled?, mirrorProjectId? }` (API v3, basic auth user
`apikey`). The optional one-way mirror
(`POST /api/v1/mirror/openproject`, dry-run default true, refused
unless `mirrorEnabled`) copies Paperclip goals to OpenProject work
packages with subject-prefix idempotency; never updates/deletes,
never auto-syncs.

Briefings: `GET /api/v1/briefing` composes report + delegated-work +
calendar-placeholder sections with next scheduled time from
`briefings = { enabled, times, timezone, persona, webhookUrl?,
webhookSecret? }`. No internal scheduler — an external scheduler
(Paperclip routine, Multica autopilot, cron) pulls the endpoint or
receives the signed `briefing.ready` webhook (existing HMAC scheme;
unsigned non-loopback delivery refused).

## What this does not do (yet)

- No domain writes anywhere; no voice approval of merges, payments,
  or health/finance writes; no LLM polish of spoken summaries.
- Persona budgets declared, enforced only via existing key spend caps.
- Calendar/reminders and designer mockup remain stubs; delegation has
  no cancel/steer or polling daemon (status on GET/report).
- Connector summary endpoints (Phase 3) and OpenProject/Paperclip/
  Multica live shapes need operator verification against real
  deployments; fixture-tested only.

## Housekeeping / stubs update (Dec 2026)

- Connector verification fixes: Paperclip `scope=accessible` + board key,
  GitHub/OpenProject pagination with partial disclosure, OpenProject mirror
  `mirrorTypeId` required (fail-closed), Multica status/duplicate handling.
- Calendar/reminders CRUD + briefing integration; designer mockup
  layout-spec to escaped HTML; persona budgets enforced (opt-in,
  429 `persona_budget_exceeded`); budget alerts from Paperclip spend fields.
- Approvals framework: voice can never approve merge/payment/health/
  finance/publish; payload-hash, expiry, idempotent; GitHub file-issue
  adapter behind writeEnabled + dry-run default.
- Residuals: H18 dispatch spend reservations, H10 key suspension,
  S14 webview Origin allowlist (`ELUVIX_TRUSTED_WEBVIEW_ORIGINS`, default
  empty), L9 OpenCode per-run password, H1 sandbox proxy (token server-side).
  L21 desktop auto-update remains document-only pending signing decision.
  TypeScript 7 attempted and reverted: typescript-eslint rejects TS 7.0.
