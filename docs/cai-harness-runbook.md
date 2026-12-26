# CrewsAIdarr (`cai`) Harness — Live Verification Runbook

> **Status: NOT run live.** This runbook was written alongside the
> Phase 4 implementation in a sandbox with no live gateway, no scoped
> keys, and no operator `cai` install. Every check below is written
> for a human operator with a running Eluvix gateway. Do not mark
> Phase 4 passed until each check has been observed live and the
> observed result recorded next to it. Unit tests (fake `cai` CLI,
> real temp git repos) cover argv construction, env scoping, approval
> mapping, diff capture, and outcome reporting — they do not prove
> any of the live behaviour below.

Phase 4 of the unified Eluvix + CrewAI + CrewsAIdarr plan: Eluvix
drives the operator-installed `cai` CLI as a one-shot batch agent in
a real git repo (harness shape 3). Model calls flow back through the
gateway under a scoped `elx_` key; the real git diff comes back for
review; nothing is committed automatically.

## Prerequisites

- Eluvix gateway running with this branch deployed; note the gateway
  base URL. Default is `http://127.0.0.1:3588/api/v1` (the
  dual-protocol demuxer). **Never point cai at `:3580`** — that is a
  302 redirect listener only.
- `cai` installed on the gateway machine: `pip install crewsaidarr`
  (ships `cai` + `crewsaidarr` console scripts). Verify:
  `cai --version` and `which cai`.
- A scoped gateway key for the harness, minted with its **own owner
  userId** (caps and memory are enforced per key owner, not per key),
  chat scope, a daily spend cap, and an expiry. Example:
  `POST /api/v1/keys` with `scopes: ["chat"]`,
  `userId: "cai-harness"`, `maxDailySpendUsd` set. The adapter
  refuses the admin password, unknown keys, and keys without chat
  scope.
- A real git repo to edit (start with a scratch repo, not production
  code), clean working tree, on a throwaway branch.

## Upstream config

```json
{
  "id": "cai-1",
  "name": "CrewsAIdarr",
  "type": "harness",
  "endpoint": "cai://local",
  "priority": 30,
  "models": ["harness/cai"],
  "apiKey": "env:CAI_HARNESS_ELX_KEY",
  "harness": {
    "kind": "cai",
    "approvals": "auto-approve-readonly",
    "cai": {
      "repoPath": "/home/operator/src/my-repo",
      "model": "openai/auto",
      "mcpEnabled": true
    }
  }
}
```

Or build the same node in the Eluvix Visual Node Routing Editor
(Harness node → kind "CrewsAIdarr (cai)") and set the target repo in
the node panel. A missing repo is a diagnostics error
(`CAI_MISSING_REPO`) and dispatch refuses without one.

## Checks

Record pass/fail + evidence for each. The phase exit criteria are
the seven "integrated" items; all must be observed, not inferred.

### 1. Routing graph shows the harness with a real model id

- [ ] `GET /v1/models` lists `harness/cai`.
- [ ] The routing editor graph shows the cai node; route-explain for
      model `harness/cai` names the cai upstream.

### 2. A prompt routes to a real cai run and a real diff comes back

- [ ] `POST /v1/chat/completions` with model `harness/cai` and a
      small concrete task (e.g. "add a `hello()` function to
      `src/util.ts` and export it").
- [ ] Response headers carry `x-eluvix-harness: cai`,
      `x-eluvix-cai-files-changed: >=1`, `x-eluvix-cai-exit-code: 0`.
- [ ] Completion text contains the cai transcript, the run report,
      per-file results, and the unified diff.
- [ ] In the repo: `git status` shows the edits unstaged;
      `git log` shows **no new commit** (auto-commit off). Review
      the diff, then commit or discard it yourself.

### 3. Exit code is not the success signal

- [ ] Point `harness.cai.gatewayUrl` at a dead loopback port
      (e.g. `http://127.0.0.1:9/api/v1`) and dispatch again. cai
      retries for roughly a minute, then exits. Expected report:
      "exited 0 but made no edits" (or the actual non-zero outcome),
      `x-eluvix-cai-files-changed: 0`, working tree unchanged.
      Restore the gateway URL afterwards.

### 4. Approvals are enforced (shell + orchestrate denied)

- [ ] With default config (`allowShell` unset), dispatch a task that
      invites a shell command (e.g. "run the test suite and fix any
      failures"). Expected: no shell command executes; the report
      states shell commands denied; file edits (if any) still land.
      Confirm from the transcript that the shell attempt was denied,
      not silently run.
- [ ] Dispatch a task that invites delegation/orchestration (e.g.
      "split this into subtasks and delegate them"). Expected:
      `orchestrate`/`delegate` do not run; if `autoApproveTools`
      listed them, the report states they were stripped. **This is
      the check that proves the policy-layer strip is sufficient** —
      cai has no argv switch to disable those tools, so if either
      executes, record it as a Phase 4 failure, not a pass.
- [ ] Optional, explicit opt-in: set `harness.cai.allowShell: true`,
      repeat the shell task, confirm the command now runs and the
      diagnostics warning `CAI_SHELL_ALLOWED` appears in the editor.
      Turn it back off.

### 5. Cost attributes to the scoped key in request_logs

- [ ] After check 2, query `request_logs` for the key owner
      (`user_id = 'cai-harness'`) over the run window: rows exist
      with prompt/completion tokens and `cost_usd`.
- [ ] The completion's usage line matches the summed rows, and the
      response `usage` object carries the same token counts. (The
      join is owner + run window — there is no per-key column — so
      run this with no other traffic under that owner.)
- [ ] Confirm the spend cap bites: set a tiny `maxDailySpendUsd` on
      a throwaway key, dispatch, and observe refusal once exceeded.

### 6. Memory writes go through the gate (MCP seam)

- [ ] With `mcpEnabled: true`, dispatch a task that asks cai to
      remember a fact via the Eluvix memory tools, then a second
      task that recalls it. Expected: the fact is stored under the
      key owner only, through the T5 gate (injection blocked, PII
      redacted), and recall returns it marked as untrusted content
      (`mcp:eluvix-mcp`) in cai's context.
- [ ] Confirm a second owner's memory does not see the fact
      (per-owner isolation).

### 7. Symlinked root does not scatter state

- [ ] Create a symlink alias to the repo
      (`ln -s /home/operator/src/my-repo ~/repo-alias`), set
      `repoPath` to the alias, dispatch a small edit. Expected: the
      run report names the canonical repo root (not the alias), the
      edit lands in the real repo, and cai's per-project memory
      (`.crewsaidarr/` under the repo) is the same store as runs via
      the real path — no second store under the alias.

### 8. Child environment is scoped (G5 spot check)

- [ ] During a long run, inspect the child environment
      (`/proc/<pid>/environ` on Linux): exactly `OPENAI_API_BASE`
      (the gateway) and one `OPENAI_API_KEY` (`elx_…`) beyond the
      scrubbed base; no `ADMIN_PASSWORD`, `NEXTAUTH_SECRET`, vendor
      keys, `CREWSAIDARR_*` overrides, or `ELUVIX_HOPS`.

### 9. Timeout discipline

- [ ] Set `harness.cai.timeoutMs: 60000` and dispatch a task that
      cannot finish in a minute. Expected: SIGTERM at the deadline
      (SIGKILL after grace if ignored), report states the timeout,
      partial edits (if any) are listed, `x-eluvix-cai-timed-out:
      true` header present. Restore the timeout.

## Failure modes worth recognising

| Symptom | Likely cause |
| --- | --- |
| `cai CLI not available` | `cai` not installed / not on PATH / resolves into a denied dir |
| `cai gateway key refused (insufficient-scope)` | key minted without `chat` scope |
| `cai gateway key refused (invalid-key)` | key unknown to this gateway, expired, or admin password used |
| `requires a target repo` | `harness.cai.repoPath` and `harness.cwd` both unset |
| `not inside a git work tree` | repoPath is not in a git repo (diff capture requires one) |
| Exit 0, no edits, ~72s duration | gateway unreachable from the child (check gatewayUrl; never `:3580`) |
| `usage: unmeasured` | no request_logs rows for the key owner in the window (calls did not flow through this gateway) |
| Dispatch refused, approval policy "never" | `approvals: "never"` (the chat harnessOverride default) — set an explicit policy on the upstream |

## Exit criteria

All seven integrated-bar items observed live: routing graph with
real model id (1), real run + real diff (2), exit-code honesty (3),
shell + orchestrate denials (4), cost attribution (5), gated memory
writes (6), symlinked-root canonicalisation (7). Checks 8–9 are
gate spot-checks (G5, timeout discipline). Record the date, gateway
version/commit, cai version, and evidence for each before calling
Phase 4 done.
