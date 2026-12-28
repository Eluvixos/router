#!/usr/bin/env python3
"""Eluvix Harness² harness runner (deep/batch tier).

Spawned by @eluvixos/router-core (harness/harness2.ts) under the operator's
own Python, where the operator installed Harness²
(google-research/harness2, Apache-2.0) at the pinned commit
6868817518876de8fd170c6a8354daca273b6191. Eluvix never bundles or
vendors Harness² or any benchmark; this integration is built on
Harness².

Harness² ships no single-task prompt CLI — it is benchmark-shaped
recursive harness refinement. The programmatic single-task path used
here is the one the pinned source exposes:

  * `harness2/core/spec.py` — the `BenchmarkAdapter` protocol
    ("Implement these and the whole method works. Nothing here is
    method logic."). This runner implements it for one ad-hoc task.
  * `harness2/demo.py` — proof an ad-hoc adapter needs no benchmark
    data (deterministic editors, no credentials).
  * `harness2/core/schedule.py:run_task` — k base rollouts, one
    recursion mode, blind selection, summary.json. No judge:
    `adapter.score` is called only by `core/judge.py`, never here.
  * `harness2/substrate/{opencode,codex}.py` — the reference argv/env
    contracts (`run_argv`/`run_env`, `exec_argv`/`exec_env`); the
    launcher body is adapter-supplied upstream by design
    ("the benchmark adapter must supply one"), so this runner supplies
    it: render the harness tree into an isolated workspace copy, run
    the executor, read the deliverable back.

Protocol:
  stdin  — one JSON job spec: run_id, prompt, executor
           ("opencode"|"codex"), solver_model, improver_model,
           codex_model, gateway_url, k, mode ("parallel"|"sequential"),
           workspace_dir, runs_dir, timeout_ms, hops, harness2_home?
           The gateway key is NOT in the spec and never in argv: it
           arrives as ELUVIX_API_KEY in this process's environment.
           Upstream Harness² does not scrub that name, so it reaches
           the executor/improver and the agent shell — the key must be
           chat-scoped, spend-capped, and revocable.
  stdout — JSON-lines events, one per line, flushed:
             {"type": "started", "run_id": ...}
             {"type": "done", "run_id": ..., "status": ...,
              "deliverable": ..., "deliverable_files": [...],
              "chosen_label": ..., "summary_path": ...,
              "usage": {"cost_usd": ...} | null}
             {"type": "error", "message": ...}
           Usage is reported only when run artifacts expose it
           (improver/selection cost); token counts are not exposed by
           the artifacts and are reported as unknown (null), never
           invented.
  exit   — 0 after a done event; nonzero after an error event.

Deliverable convention (defined here, since an ad-hoc task has no
benchmark artifact layout): the executor is instructed to write its
final deliverable under `output/` in its workspace copy (answer.md for
text). Extraction reads `output/*` text files from the selected run
directory; if none exist it falls back to the executor's final message
from the captured event stream. That fallback is heuristic and is
labelled as such in the Eluvix docs.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# Real stdout is reserved for JSON-lines events; Harness² core prints
# progress lines, so its stdout is redirected to stderr during the run.
_EVENT_OUT = os.fdopen(os.dup(1), "w", encoding="utf-8")


def emit(event: dict) -> None:
    _EVENT_OUT.write(json.dumps(event) + "\n")
    _EVENT_OUT.flush()


def fail(message: str) -> int:
    emit({"type": "error", "message": message})
    return 1


DELIVERABLE_INSTRUCTION = (
    "\n\n---\n\n"
    "Write your final deliverable to `output/answer.md` in the workspace "
    "(create the `output/` directory if needed; additional deliverable "
    "files may also go under `output/`). Your final message should "
    "summarize what you produced."
)

BASE_SYSTEMPROMPT = (
    "You are an autonomous agent completing a task in an isolated "
    "workspace. Inspect the workspace first, plan briefly, do the work "
    "with the tools available, and verify the result before finishing. "
    "Write the final deliverable under `output/` as instructed.\n"
)

# Source-workspace copy exclusions: VCS internals and dependency trees
# are not task material and can be enormous.
_COPY_IGNORE = shutil.ignore_patterns(".git", "node_modules", "__pycache__", ".venv")

_TEXT_CAP = 60_000


def _read_text_capped(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")[:_TEXT_CAP]
    except OSError:
        return ""


def _opencode_final_text(events_path: Path) -> str:
    """Last assistant text part from an OpenCode `--format json` stream."""
    text = ""
    try:
        lines = events_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        part = event.get("part") if isinstance(event.get("part"), dict) else {}
        if event.get("type") == "text" and isinstance(part.get("text"), str):
            if part["text"].strip():
                text = part["text"]
    return text


class EluvixTaskAdapter:
    """BenchmarkAdapter for one ad-hoc Eluvix task (see module docstring)."""

    def __init__(self, spec: dict, deadline: float):
        from harness2 import config
        from harness2.core import tree as harness_tree
        from harness2.core.spec import BenchPrompts, BenchSpec, resolve_channel_model
        from harness2.substrate.codex import CodexSubstrate
        from harness2.substrate.opencode import OpencodeSubstrate

        self._config = config
        self._tree = harness_tree
        self.job = spec
        self.deadline = deadline
        self.executor = spec["executor"]
        self.prompt = spec["prompt"]
        self.workspace_src = Path(spec["workspace_dir"])
        self.runs_root = Path(spec["runs_dir"]) / spec["run_id"]
        self.runs_root.mkdir(parents=True, exist_ok=True)
        self._executions = self.runs_root / "executions"
        self._executions.mkdir(parents=True, exist_ok=True)

        # The improver/selector channel is OpenCode even for the codex
        # executor: upstream proposer channels are claude_cli|opencode
        # (core/spec.py CHANNELS), independent of the solver substrate.
        channel = resolve_channel_model("opencode", spec["improver_model"], effort="high")
        if self.executor == "codex":
            self.substrate = CodexSubstrate()
            install_mode = "codex_root"
        else:
            self.substrate = OpencodeSubstrate()
            install_mode = "workspace_agents_md"
        self.spec = BenchSpec(
            name="eluvix",
            runs_root=self.runs_root,
            install_mode=install_mode,
            prompts=BenchPrompts(
                work="complete the task described in the workspace instructions",
                deliverable_word="deliverable",
            ),
            channels={"proposer": channel, "selector": channel},
            allow_subagents=(self.executor == "opencode"),
        )
        self._base = self.runs_root / "base-harness"
        self._write_base_harness()

    # -- BenchmarkAdapter surface -------------------------------------
    def tasks(self, split: str = "all") -> list[str]:
        return [self.job["run_id"]]

    def domain_of(self, task_id: str) -> str:
        return "eluvix"

    def task_prompt(self, task_id: str) -> str:
        return self.prompt

    def task_files(self, task_id: str) -> Path | None:
        return self.workspace_src if self.workspace_src.is_dir() else None

    def base_harness(self) -> Path:
        return self._base

    def validate_tree(self, tree: dict) -> None:
        return None

    def score(self, run_dir: Path, task_id: str) -> dict | None:
        # No judge in the Eluvix path; selection is proposer-based.
        return None

    def delivered(self, run_dir: Path) -> bool:
        return bool(self.deliverable_text(run_dir).strip())

    def trajectory(self, run_dir: Path, *, obs_trunc: int) -> str:
        events = Path(run_dir) / "events.jsonl"
        if not events.is_file():
            return ""
        try:
            return self.substrate.read_trajectory(
                events, obs_trunc=obs_trunc, max_chars=obs_trunc
            )
        except Exception:
            return _read_text_capped(events)

    def deliverable_files(self, run_dir: Path) -> dict[str, str]:
        out_dir = Path(run_dir) / "workspace" / "output"
        files: dict[str, str] = {}
        if out_dir.is_dir():
            for path in sorted(out_dir.rglob("*")):
                if path.is_file():
                    text = _read_text_capped(path)
                    if text.strip():
                        files[str(path.relative_to(out_dir))] = text
        if not files:
            final = _read_text_capped(Path(run_dir) / "final_message.txt")
            if final.strip():
                files["answer.md"] = final
        return files

    def deliverable_text(self, run_dir: Path) -> str:
        files = self.deliverable_files(run_dir)
        if not files:
            return ""
        if len(files) == 1:
            return next(iter(files.values()))
        return "\n\n".join(f"## {name}\n\n{text}" for name, text in files.items())

    # -- execution -----------------------------------------------------
    def _write_base_harness(self) -> None:
        surface = self.substrate.surface()
        base = {name: "" for name in surface.always_on}
        if self.executor == "codex":
            base["AGENTS.md"] = BASE_SYSTEMPROMPT
        else:
            base["systemprompt.md"] = BASE_SYSTEMPROMPT
        self._tree.write_tree(surface, base, self._base, stubs=False)

    def _remaining(self) -> int:
        return max(30, int(self.deadline - time.time()))

    def execute(
        self, task_id: str, harness_dir: Path | None, run_id: str, *, timeout: int | None = None
    ) -> Path:
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "__", run_id)
        run_dir = self._executions / safe
        if (run_dir / "events.jsonl").is_file():
            return run_dir  # idempotent by run_id (protocol contract)
        workspace = run_dir / "workspace"
        workspace.mkdir(parents=True, exist_ok=True)
        if self.workspace_src.is_dir():
            shutil.copytree(
                self.workspace_src, workspace, dirs_exist_ok=True, ignore=_COPY_IGNORE
            )
        tree_dir = Path(harness_dir) if harness_dir else self._base
        if self.executor == "codex":
            argv, env = self._prepare_codex(tree_dir, workspace, run_dir)
        else:
            argv, env = self._prepare_opencode(tree_dir, workspace, run_dir)
        events_path = run_dir / "events.jsonl"
        wall = min(timeout or self._remaining(), self._remaining())
        with events_path.open("w", encoding="utf-8") as events_out:
            proc = subprocess.run(
                argv,
                cwd=workspace,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=events_out,
                stderr=subprocess.PIPE,
                text=True,
                timeout=wall,
            )
        (run_dir / "stderr.txt").write_text((proc.stderr or "")[-8192:], encoding="utf-8")
        if self.executor == "codex":
            from harness2.substrate.codex import final_message

            final = final_message(events_path)
        else:
            final = _opencode_final_text(events_path)
        (run_dir / "final_message.txt").write_text(final, encoding="utf-8")
        return run_dir

    def _prepare_opencode(self, tree_dir: Path, workspace: Path, run_dir: Path):
        """Render the harness tree as OpenCode-loadable workspace files.

        Mirrors the workspace_agents_md install mode: always-on prose
        composed into AGENTS.md, skills/subagents/scripts/plugins under
        .opencode/ + scripts/ (the render the JobBench adapter performs
        launcher-side; reimplemented here so no benchmark code is
        imported).
        """
        staged = tree_dir
        parts = []
        for name, heading in (
            ("systemprompt.md", None),
            ("guardrails.md", "# Operating Guardrails"),
            ("tool_descriptions/tool_guidance.md", None),
            ("LongTermMEMORY.md", "# Long-Term Memory"),
        ):
            body = _read_text_capped(staged / name).strip()
            if body:
                parts.append(f"{heading}\n\n{body}" if heading else body)
        scripts = sorted((staged / "scripts").glob("*.py")) if (staged / "scripts").is_dir() else []
        if scripts:
            listing = "\n".join(f"- `python scripts/{s.name}`" for s in scripts)
            parts.append(
                "# Helper scripts (run via Bash)\n\nDeterministic helpers are "
                "available in `./scripts`:\n\n" + listing
            )
        if parts:
            (workspace / "AGENTS.md").write_text("\n\n".join(parts) + "\n", encoding="utf-8")
        skills = staged / "skills"
        if skills.is_dir():
            for skill_md in sorted(skills.glob("*/SKILL.md")):
                shutil.copytree(
                    skill_md.parent,
                    workspace / ".opencode" / "skills" / skill_md.parent.name,
                    dirs_exist_ok=True,
                )
        subagents = staged / "sub_agents"
        if subagents.is_dir():
            for agent_md in sorted(subagents.glob("*/AGENT.md")):
                dest = workspace / ".opencode" / "agent" / f"{agent_md.parent.name}.md"
                dest.parent.mkdir(parents=True, exist_ok=True)
                text = agent_md.read_text(encoding="utf-8", errors="replace")
                if not re.search(r"(?m)^mode:\s*subagent", text):
                    if text.lstrip().startswith("---"):
                        text = re.sub(r"^---\n", "---\nmode: subagent\n", text, count=1)
                    else:
                        text = "---\nmode: subagent\ndescription: delegated subagent\n---\n\n" + text
                dest.write_text(text, encoding="utf-8")
        for script in scripts:
            (workspace / "scripts").mkdir(exist_ok=True)
            shutil.copy(script, workspace / "scripts" / script.name)
        plugins = staged / "plugin"
        if plugins.is_dir():
            for plugin in sorted(plugins.glob("*.ts")):
                if plugin.name.startswith("_"):
                    continue
                dest_dir = workspace / ".opencode" / "plugin"
                dest_dir.mkdir(parents=True, exist_ok=True)
                shutil.copy(plugin, dest_dir / plugin.name)

        # Self-contained eluvix provider for the workspace when the
        # solver routes through this gateway (same provider block shape
        # as the configurator recipe; the key itself stays in the
        # environment, referenced by name only). Non-eluvix providers
        # come from the operator's global OpenCode config.
        solver = self.job["solver_model"]
        if solver.startswith("eluvix/"):
            models = {}
            for model in (solver, self.job["improver_model"]):
                if model.startswith("eluvix/"):
                    bare = model.split("/", 1)[1]
                    models[bare] = {"name": f"{bare} (via Eluvix)"}
            (workspace / "opencode.json").write_text(
                json.dumps(
                    {
                        "$schema": "https://opencode.ai/config.json",
                        "provider": {
                            "eluvix": {
                                "name": "Eluvix",
                                "npm": "@ai-sdk/openai-compatible",
                                "options": {
                                    "baseURL": self.job["gateway_url"],
                                    "apiKey": "{env:ELUVIX_API_KEY}",
                                },
                                "models": models,
                            }
                        },
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )

        argv = self.substrate.run_argv(
            self.prompt + DELIVERABLE_INSTRUCTION,
            workspace,
            solver,
            title=f"eluvix-{self.job['run_id']}",
        )
        env = self.substrate.run_env(os.environ, workspace, model=solver)
        env["XDG_DATA_HOME"] = str(run_dir / ".ocdata")
        env["XDG_STATE_HOME"] = str(run_dir / ".ocstate")
        return argv, env

    def _prepare_codex(self, tree_dir: Path, workspace: Path, run_dir: Path):
        """Stage the codex_root tree + a per-run CODEX_HOME.

        The config.toml mirrors install.py:configure_codex (Responses
        wire API, env_key naming the variable codex reads the key from),
        pointed at the Eluvix gateway instead of the upstream bridge.
        """
        install = self.substrate.materialise(tree_dir, self.spec, {})
        for entry in ("AGENTS.md", ".agents", "scripts", ".codex"):
            src = install.staging_dir / entry
            if not src.exists():
                continue
            dest = workspace / entry
            if src.is_dir():
                shutil.copytree(src, dest, dirs_exist_ok=True)
            else:
                shutil.copy2(src, dest)
        codex_home = run_dir / "codex-home"
        codex_home.mkdir(parents=True, exist_ok=True)
        (codex_home / "config.toml").write_text(
            f"model = {json.dumps(self.job['codex_model'])}\n"
            'model_provider = "eluvix"\n'
            "[model_providers.eluvix]\n"
            'name = "Eluvix Responses endpoint"\n'
            f"base_url = {json.dumps(self.job['gateway_url'])}\n"
            'wire_api = "responses"\n'
            'env_key = "VERTEX_PROXY_KEY"\n',
            encoding="utf-8",
        )
        argv = self.substrate.exec_argv(
            self.prompt + DELIVERABLE_INSTRUCTION, workspace, self.job["codex_model"]
        )
        env = self.substrate.exec_env(os.environ, codex_home=codex_home)
        return argv, env


def main() -> int:
    raw = sys.stdin.read()
    try:
        spec = json.loads(raw)
    except json.JSONDecodeError as exc:
        return fail(f"invalid job spec JSON: {exc}")
    run_id = str(spec.get("run_id") or "")
    emit({"type": "started", "run_id": run_id})

    # Harness² config.py reads env at import time; the dispatch spec is
    # authoritative over the checkout .env (shell values win upstream).
    os.environ["HARNESS2_SOLVER_MODEL"] = spec["solver_model"]
    os.environ["HARNESS2_IMPROVER_MODEL"] = spec["improver_model"]
    os.environ["HARNESS2_RUNS_DIR"] = spec["runs_dir"]
    if spec.get("executor") == "codex":
        os.environ["HARNESS2_CODEX_BASE_URL"] = spec["gateway_url"]
        os.environ["HARNESS2_CODEX_MODEL"] = spec["codex_model"]
    home = spec.get("harness2_home")
    if home:
        sys.path.insert(0, str(home))

    try:
        from harness2.core import schedule
        from harness2.core.proposer import Proposer
    except ImportError as exc:
        return fail(
            f"cannot import harness2 ({exc}); install Harness² at the pinned "
            "commit 6868817518876de8fd170c6a8354daca273b6191 and set "
            "harness.harness2.home to the checkout (Eluvix never ships it)"
        )

    deadline = time.time() + max(60, int(spec.get("timeout_ms") or 1_800_000) // 1000)
    try:
        adapter = EluvixTaskAdapter(spec, deadline)
        adapter.substrate.preflight()
        channel = adapter.spec.channels["proposer"]
        proposer = Proposer(spec=channel, audit_dir=adapter.runs_root / "audit")
        # Core progress prints go to stderr; stdout is the event channel.
        real_stdout = sys.stdout
        sys.stdout = sys.stderr
        try:
            result = schedule.run_task(
                run_id,
                int(spec["k"]),
                adapter=adapter,
                prop=proposer,
                runs_root=adapter.runs_root,
                modes=(schedule.mode_token(spec["mode"]),),
            )
        finally:
            sys.stdout = real_stdout
    except Exception as exc:  # noqa: BLE001 - reported as an error event
        return fail(f"{type(exc).__name__}: {exc}")

    mode_token = schedule.mode_token(spec["mode"])
    selection = result.selections.get(mode_token) or {}
    summary_path = (
        schedule.Namespace("eluvix", adapter.substrate.name, "agg", int(spec["k"]))
        .task_dir(adapter.runs_root, run_id)
        / "summary.json"
    )
    if result.status != "ok" or not selection.get("chosen_run_dir"):
        detail = "; ".join(result.errors) or f"status {result.status}"
        return fail(f"Harness² run did not produce a selected deliverable: {detail}")

    chosen_dir = Path(selection["chosen_run_dir"])
    files = adapter.deliverable_files(chosen_dir)
    # Usage from artifacts only: improver/selection cost recorded in the
    # summary. Token counts are not exposed; report null (unknown).
    cost = 0.0
    for stage in (result.modes.get(mode_token) or {}).get("stages") or []:
        if isinstance(stage, dict) and isinstance(stage.get("usd"), (int, float)):
            cost += float(stage["usd"])
    if isinstance(selection.get("usd"), (int, float)):
        cost += float(selection["usd"])
    emit(
        {
            "type": "done",
            "run_id": run_id,
            "status": result.status,
            "deliverable": adapter.deliverable_text(chosen_dir),
            "deliverable_files": sorted(files),
            "chosen_label": selection.get("chosen_label") or "",
            "summary_path": str(summary_path),
            "usage": {"cost_usd": cost} if cost > 0 else None,
        }
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
