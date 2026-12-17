# Eluvix Personas & Secretary Progress Report (Phase 1)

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

## What Phase 1 does not do

- No coder delegation yet (secretary → Multica issue → coder run is
  Phase 2), no domain write connectors (Fitdjinn/BoltBooks/BokBot/
  IroncladGrants read connectors are Phase 3), designer tools are an
  allowlist stub, calendar/reminders are allowlist stubs.
- No LLM polish of the spoken summary (deterministic composition only).
- Persona budgets are declared, not yet enforced beyond existing key
  spend caps. Tool allowlists are declared policy; enforcement at each
  tool surface lands with the Phase 2 delegation work.
- OpenProject is intentionally not integrated yet: Paperclip is the
  company layer, Multica the work layer; OpenProject would be a
  read-mostly mirror for human stakeholders, not a third source of
  truth.
