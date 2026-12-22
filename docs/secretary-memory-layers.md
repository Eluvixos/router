# Secretary memory layers — design proposal (for review)

Status: **proposal, not a decision.** This document is written for
review — by Josh, and by Sheryl — before anything here is built.
Nothing in it is settled until the open decisions in §7 are answered.

Base: main `9784eb32` (after PR #75, the MemPalace provider).
Related work: PR #67 (personas phase 1), phases 2–4 (Dec 17),
PR #73 (41 audit findings), PR #75 (MemPalace provider, prototype),
PR #76 (workflow enforcement follow-up), PR #33 (TypeScript 7).

## 1. The vision (Sheryl, 2026-12-21)

> "a general purpose harness with layers of memory so it can keep
> multiple contexts and projects in its state that I might interact
> with on a daily basis. The main ones will be paperclip, multica,
> openproject and fitdjinn my health app, but I want it to generally
> be able to juggle all of those tasks and determine which context
> I'm talking about. Perhaps we need to keep a set of keywords for
> each project."

So the secretary is not one project with one memory. It is one
harness that holds several contexts at once — Paperclip, Multica,
OpenProject, Fitdjinn, and whatever comes next — and has to work out
which one the user is talking about, most of the time without being
asked.

## 2. What already exists in main

The personas direction is the foundation this proposal builds on,
not something to redo:

- **PR #67, personas phase 1** — persona registry, memory scopes,
  the domain-connector contract, two read connectors (Paperclip,
  GitHub), and the secretary progress report that WatchTalk speaks
  on the watch. Built-in personas: `coder`, `designer`, `secretary`
  (see `docs/personas.md`). A persona is a bundle: identity, TTS
  voice, model-tier policy, tool allowlist, memory scopes, budget
  defaults, approval rules.
- **Phase 2 (Dec 17) — delegation.** The secretary can hand work to
  another persona / agent rather than doing everything itself.
- **Phase 3 (Dec 17) — domain connectors** (Fitdjinn, BoltBooks,
  BokBot, Ironclad) with domain scope gating. Keys carry
  `domain:<name>` scopes (`health`, `finance`, `farm`, `grants`, …)
  and recall merges the persona partition + the shared partition +
  each granted domain partition, deduped.
- **Phase 4 (Dec 17) — designer tools / OpenProject / briefings.**
- **PR #75 — MemPalace provider (prototype).** A swappable
  `ContextProvider` (`packages/router-core/src/context/mempalace.ts`)
  talking MCP Streamable-HTTP to a local MemPalace hub
  (`http://127.0.0.1:8765/mcp`). Verbatim drawer storage, wing/room
  scoping, no per-user RBAC of its own. See
  `MEMPALACE-PROTOTYPE.md` in the workspace (not in the repo) for
  the live-test status — at the time of writing, the provider has
  passed its stub-hub tests but a live remember→recall round-trip
  against a real hub has **not** passed: the hub itself errored on
  every search in the sandbox (embedding-model download defect, see
  §6). Do not build the layers design on an assumption that the
  live hub is proven.

Memory scopes today are `shared`, `persona:<id>`, `domain:<name>`,
with writes landing in the persona partition
(`<user>::persona:<id>`). The layers in this proposal sit **on top
of** those scopes — a layer is *how deep* the recall goes, a scope
is *whose / which project's* memory it reads. Both apply at once.

## 3. The context rule (Sheryl, 2026-12-21 20:05 Chicago)

> "lets ask about context after the audio has come in if there are
> multiple contexts to make sure we perceived it right. If the
> context is obvious like 'add two pieces of pizza to my diet' no
> need to ask."

This is the disambiguation policy, and it is the only part of this
proposal that is already decided:

1. **Guess first, from keywords** (§4). Every incoming turn is
   scored against each project's keyword set.
2. **Obvious → act.** One context clearly wins (or the utterance
   matches a project-specific pattern, e.g. food → Fitdjinn) — do
   the thing, no question. Saying which context was assumed in the
   reply is cheap and makes a wrong guess visible.
3. **Ambiguous → ask, after the audio has come in.** If two or more
   contexts could plausibly fit, do not act on a guess. Wait until
   the audio turn is complete, then ask a short confirmation
   ("Did you mean Fitdjinn or OpenProject?") before acting.
4. **No match → generic fallback.** If nothing scores, use the
   generic context (§4.5) and the secretary persona's shared memory
   — do not silently pick a project.

The ask happens *after* the audio, never mid-utterance: interrupting
speech to disambiguate is worse than a one-line question afterwards.

## 4. Keyword sets per project (proposal)

Keyword sets are the router's first guess. They are data, not code:
they should live in config (per-persona / per-project) so Sheryl can
add a word without a code change, and so a new project gets a set
when it is added rather than being invisible to the router.

Scoring proposal: exact project-name and domain terms score highest,
ordinary words score lower, and a project-specific *pattern*
(e.g. "add … to my diet", "log … calories") beats a bag of loose
keywords. Negative keywords (words that rule a project *out*) are
worth having — e.g. "pizza" in a code discussion is not Fitdjinn —
but keep the first version to positive scoring only and add
negatives only if misroutes show up.

### 4.1 Paperclip

Paperclip is the code / repo project (the Eluvix-adjacent agent
harness work). Keywords: `paperclip`, `repo`, `repository`, `PR`,
`pull request`, `merge`, `branch`, `commit`, `CI`, `build`, `test`,
`audit`, `finding`, `vulnerability`, `deploy`, `release`.

Example utterances:

- "What did the audit find in paperclip?" → Paperclip.
- "Is the PR green yet?" → Paperclip (weak alone — "PR" also appears
  in OpenProject task talk; see §4.6).
- "Push the fix and open the PR" → Paperclip.

### 4.2 Multica

Multica is the multi-agent / multi-context project. Keywords:
`multica`, `agent`, `agents`, `harness`, `orchestrat`, `swarm`,
`delegate`, `delegation`, `subagent`, `context switch`, `multi`.

Example utterances:

- "Have multica delegate the review to the coder agent" → Multica.
- "How many agents are running?" → Multica.
- "Switch context to the other project" → Multica (context switching
  is its home turf — but note this can also be a generic secretary
  request; score it Multica, fall back to generic if no agent work
  follows).

### 4.3 OpenProject

OpenProject is tasks, projects, and planning. Keywords:
`openproject`, `task`, `ticket`, `issue`, `sprint`, `backlog`,
`milestone`, `roadmap`, `assign`, `due`, `deadline`, `project plan`,
`board`, `kanban`.

Example utterances:

- "What's due this week in openproject?" → OpenProject.
- "Move the onboarding task to done" → OpenProject.
- "Add a ticket for the onboarding flow" → OpenProject.

### 4.4 Fitdjinn (health app)

Fitdjinn is health, food, and workouts. Keywords: `fitdjinn`,
`diet`, `food`, `meal`, `calorie`, `calories`, `pizza`, `recipe`,
`workout`, `exercise`, `run`, `steps`, `weight`, `sleep`, `health`,
`log`, `ate`, `drank`, `protein`, `macros`.

Example utterances:

- "Add two pieces of pizza to my diet" → Fitdjinn. **Obvious, no
  ask** — this is Sheryl's own example of the obvious case.
- "Log a 5k run" → Fitdjinn.
- "What did I eat yesterday?" → Fitdjinn.

Fitdjinn gets the strongest project-specific patterns because its
vocabulary (food, body, workouts) rarely overlaps the others — and
because a health misroute (logging food into a code project) is the
most embarrassing failure mode.

### 4.5 Generic fallback

When nothing scores above threshold: the `secretary` persona's
shared memory, no project wing, no domain connector. Keywords:
`remind`, `reminder`, `calendar`, `schedule`, `briefing`, `summary`,
`what's on today`, `note`, `remember`.

Example utterances:

- "Remind me at 6 to call Josh" → generic (reminder, not a project).
- "Give me the morning briefing" → generic (briefing pulls across
  projects; it is a *read across* contexts, not a switch into one).

The briefing is the one deliberate cross-context read: it summarises
all projects, so it must not be forced into a single wing.

### 4.6 Ambiguity examples (ask after the audio)

- "Is the PR green yet?" — Paperclip (code PR) vs OpenProject (a
  task about a PR). Ask.
- "Add a ticket for the login bug" — OpenProject (ticket) vs
  Paperclip (the bug lives in a repo). Ask, unless a project was
  already active in this session — see §5, session continuity.
- "Log it" — Fitdjinn (food/workout) vs generic (a note) vs
  Paperclip (a finding). Ask.
- "What's the status?" — no project words at all. Ask, or answer
  from the *current* session context if one is already established.

**Session continuity (proposal):** once a context has been
established in a session (by an obvious utterance or a confirmed
answer), keep it as the default for follow-up turns until a new
project's keywords clearly win or the user switches. "What's the
status?" right after ten minutes of Fitdjinn talk is Fitdjinn.
This is the single biggest reducer of repeated questions, and it
is cheap to implement — but it is still a proposal, see §7.

## 5. Layers — MemPalace L0–L3 mapped onto Eluvix L0–L2

MemPalace has four layers; Eluvix recall blocks carry three levels
(`level: 'L0' | 'L1' | 'L2'`, see
`packages/router-core/src/context/types.ts`; OpenViking already has
a `readingLevel` config defaulting to L1). The MemPalace provider
currently always recalls at L1 (`mempalace.ts` tags every block
`level: 'L1'`). The mapping below is the proposal for what each
layer holds and when it is read.

| MemPalace layer | Eluvix level | What lives there | When it is read |
| --- | --- | --- | --- |
| **L0 — identity** | **L0** | Who Sheryl is to this project: name, preferences that never change per project (voice, units — metric vs imperial for Fitdjinn, default repo for Paperclip), standing rules ("leave audit PRs open, never merge them", "BoltBooks goes straight to main"). Small, stable, always on. | Every turn. Always included, cheapest layer. |
| **L1 — essential story** | **L1** | The current state of the project in a few lines: what Sheryl is working on right now, the last few decisions, open threads (e.g. "PR #33 TypeScript 7, waiting on Josh", "migration 013 not yet applied to prod"). The working memory of the project. | Every turn, after L0. This is what the prototype already does — recall today *is* L1. |
| **L2 — on-demand** | **L2** | The verbatim history: full past turns, drawer contents, older decisions, per-day logs. Retrieved only when the query needs it — semantic search over drawers, wing-scoped. | Only when L0+L1 do not answer the turn, or the user asks for history ("what did we decide about…?", "what did I eat last Tuesday?"). |
| **L3 — deep search** | **L2 (folded in)** | Exhaustive search: cross-wing, cross-room, long-range retrieval with reranking, the "dig through everything" mode. | Only on explicit request or when L2 comes back empty on a history question. |

**Why L3 folds into Eluvix L2:** Eluvix has three levels, MemPalace
has four, so something has to give. The proposal is to fold L3 into
L2 as an *escalation within* L2 (L2 first pass → L2 deep pass with
wider scope and rerank) rather than inventing a fourth Eluvix level
— inventing L4 would touch every provider's `level` type, the
`RecallResult` contract, and the budget accounting, for one
provider's distinction. If deep search turns out to need its own
budget and labelling, that is a reason to revisit; until then, keep
the contract at three levels.

**What changes in the provider (proposal, not built):**

- `mempalace.ts` recall takes a target level: L0 reads the identity
  drawer(s) only; L1 is today's behaviour (wing-scoped search,
  limit 8); L2 widens the search (larger limit, cross-room within
  the wing, optional rerank); L3-style deep search is L2 with the
  widest scope and is labelled as such in the returned block so the
  caller can tell a deep hit from a recent one.
- A `readingLevel` config on `MemoryConfig.mempalace`, mirroring
  OpenViking's `config.openviking.readingLevel` (default L1), so a
  deployment can cap how deep recall goes — e.g. voice turns on the
  watch stay at L1 for latency, while a briefing read goes to L2.
- Budget: L0 is near-free and always in; L1 is the default budget;
  L2/L3-deep draws from the same `budgetTokens` the caller passes,
  and the provider should stop escalating when the budget is spent
  rather than truncating silently mid-answer.

## 6. Wing / room mapping (recommendation)

MemPalace organises storage as wings (people/projects) → rooms
(topics) → drawers (verbatim content). The provider today defaults
to wing `eluvix-<user>-<context>` (context = agentId, else
personaId, else `shared`) and room = session slug, else `general`.

**Recommendation: wing per project, room per day.**

- **Wing per project** — `eluvix-<user>-paperclip`,
  `eluvix-<user>-multica`, `eluvix-<user>-openproject`,
  `eluvix-<user>-fitdjinn`, plus `eluvix-<user>-shared` for the
  generic fallback. This is the isolation boundary: recall is
  wing-scoped server-side *and* re-checked client-side, so a
  Fitdjinn query can never surface Paperclip content. It also maps
  cleanly onto the existing memory scopes (`domain:<name>` ≈ a wing)
  and onto the keyword router — the router picks a wing, and the
  provider reads that wing. A deliberately shared wing
  (`MemoryConfig.mempalace.wing`) stays as the opt-in for team
  palaces.
- **Room per day, not per session** — `2026-12-21`, `2026-12-22`, …
  instead of the raw session id. Why: the secretary's unit of work
  is a *day* ("what did I eat yesterday?", "what did we do this
  morning?"), not a session — sessions come and go with every voice
  turn, and a per-session room scatters one day's Fitdjinn logging
  across a dozen rooms that recall then has to stitch back together.
  Per-day rooms make "yesterday" a single room lookup, make the
  morning briefing a read of today's and yesterday's rooms, and
  keep room counts bounded (one per project per day). The session
  id is still recorded *inside* the drawer content / `source_file`
  (`eluvix:<userId>` today — extend to carry the session) so a
  single turn can still be traced.
- **Topic rooms as an escape hatch, not the default.** If a project
  grows a long-lived topic that spans days (e.g. an OpenProject
  epic, a Paperclip audit), that topic can get a named room
  (`openproject:epic-onboarding`) by explicit configuration. Do not
  auto-create topic rooms from keywords — that is how a tidy palace
  becomes a thousand empty rooms.

This changes the provider default (`mempalaceRoomForScope`), so it
needs a small migration note for the prototype's existing rooms:
per-session rooms already written stay readable; new writes go to
per-day rooms. No data migration is proposed — old rooms age out
of L1/L2 recall naturally.

## 7. Supersession — what changes, and where the truth lives

Two stores, two jobs. Do not merge them.

- **MemPalace drawers are the verbatim history.** Append-only by
  design: a corrected fact is recalled *alongside* the old one —
  drawer search has no supersession. That is a feature for history
  ("what did we originally decide?") and a bug for current truth
  ("what is the current dose / the current head commit?").
- **Graphiti is the store for facts that change.** Its knowledge
  graph has `kg_supersede`, temporal edges, and contradiction
  handling — it is the right place for "the current X is Y, the old
  X is superseded". When a fact changes, write the new fact to
  Graphiti (which supersedes the old edge) *and* file the turn
  verbatim in MemPalace (so the history of the change is kept).

Proposed rule for recall: when both stores answer, Graphiti's
current fact wins for "what is true now" questions, and MemPalace's
verbatim drawers win for "what happened / what was said"
questions. If the two disagree and the question is ambiguous, say
so in the reply ("Graphiti says the current head is X; the drawer
from Tuesday says Y") rather than silently picking one. The
provider does not need to implement this merge — the caller (the
secretary persona's recall composition, which already merges
persona + shared + domain partitions) is where the two sources
meet.

## 8. Open decisions (for Josh)

1. **Layers → levels:** is folding MemPalace L3 into Eluvix L2
   (deep search as an escalation within L2) right, or should
   Eluvix grow a fourth level? What should the L2-deep budget be
   relative to L1?
2. **Room granularity:** per-day rooms as recommended in §6, or
   keep per-session rooms and add a per-day *index* instead?
   Either way, who owns the room naming — provider default, or
   per-project config?
3. **Session continuity:** is keeping the established context as
   the default for follow-up turns (§4.6) acceptable, and what
   ends a session's context — a timeout, a new day, an explicit
   switch ("switch to fitdjinn")?
4. **Keyword sets as config:** where do they live — persona
   config, a new per-project config file, or the router config?
   And who maintains them — Sheryl by hand, or learned from
   corrections when she answers a disambiguation question?
5. **The briefing read:** the morning briefing reads *across*
   wings. Is that a privileged cross-wing read (secretary persona
   only), and does it need its own scope/approval, or is it just
   L1 recall per wing concatenated?
6. **Live hub first:** the MemPalace provider is still unproven
   against a real hub (see §2). Should the layers work wait until
   a live remember→recall round-trip passes on a real machine, or
   proceed against the stub with the live test as a gate before
   merge?
7. **Supersession UX:** when Graphiti and MemPalace disagree,
   should the secretary surface the disagreement (§7) or resolve
   it silently in favour of Graphiti?

## 9. What this proposal does not decide

- It does not pick a default memory provider for the secretary.
  MemPalace, Graphiti, mem0, and the builtin provider each keep
  their job; the secretary composes them.
- It does not change the context rule in §3 — that was Sheryl's
  decision, recorded verbatim.
- It does not change persona scopes, key scopes, or approval
  rules. A keyword match never grants a scope the key does not
  already have: routing into Fitdjinn still requires the
  `domain:health` grant, and a misroute that hits a scope boundary
  fails closed, as today.
- It does not promise the live hub works. See §2 and the prototype
  note — the round-trip is still the open verification step.
