#!/usr/bin/env python3
"""Eluvix Antigravity SDK harness runner.

Spawned by @eluvixos/router-core (harness/antigravity-sdk.ts) under the
operator's own Python, where the operator installed the Google
Antigravity SDK (`pip install google-antigravity==0.1.24`). Eluvix never
bundles or vendors the SDK or any model.

Protocol:
  stdin  — one JSON job spec:
             prompt, mode ("litert" | "openai" | "gemini"),
             system_instructions?, conversation_id?,
             session_continuation_mode?, workspaces?,
             litert: model_path, backend ("gpu" | "npu"),
                     enable_speculative_decoding?, cache_dir?
             openai: model, base_url
             gemini: model, api_key
             mcp_servers?: [{name, command, args, env, enabled_tools}]
             policies?: {posture: "deny-default-readonly",
                         readonly_tools: [str], mcp_tools: [str]}
           The Gemini api_key arrives only inside this spec — never argv
           (world-readable via /proc), never the environment (inherited
           by every grandchild the SDK spawns).
  stdout — JSON-lines events, one per line, flushed:
             {"type": "chunk", "text": ...}
             {"type": "tool_call", "name": ..., "server_name": ...}
             {"type": "tool_result", "name": ..., "error": ...}
             {"type": "usage", "prompt_tokens": ..., "completion_tokens": ...,
              "thoughts_tokens": ..., "total_tokens": ...}
             {"type": "done", "conversation_id": ..., "stop_reason": ...}
             {"type": "error", "message": ...}
  exit   — 0 after a done event; nonzero after an error event.

Policy posture is deny-by-default: deny_all() plus allow() for the
read-only builtin tools named in the spec and, when Eluvix MCP is wired
in, allow() for exactly the enabled MCP tools. Interactive ask_user
approval is not wired in v1 — mutating tools are denied headlessly.
"""

import asyncio
import json
import sys


def emit(event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def fail(message):
    emit({"type": "error", "message": message})
    return 1


def build_policies(spec, mcp_server_configs):
    """Deny-by-default policies: read-only builtins + enabled MCP tools."""
    from google.antigravity.hooks import policy

    posture = (spec.get("policies") or {}).get("posture", "deny-default-readonly")
    if posture != "deny-default-readonly":
        raise ValueError(f"unknown policy posture: {posture!r}")
    policies = [policy.deny_all()]
    for tool in (spec.get("policies") or {}).get("readonly_tools") or []:
        policies.append(policy.allow(str(tool)))
    mcp_tools = (spec.get("policies") or {}).get("mcp_tools") or []
    for server in mcp_server_configs:
        if mcp_tools:
            policies.extend(policy.allow(server, mcp_tools=[str(t) for t in mcp_tools]))
    return policies


def build_config(spec):
    from google.antigravity import (
        LiteRTAgentConfig,
        LocalAgentConfig,
        LocalOpenAIAgentConfig,
        types,
    )

    mode = spec.get("mode")
    mcp_server_configs = []
    for entry in spec.get("mcp_servers") or []:
        mcp_server_configs.append(
            types.McpStdioServer(
                name=str(entry["name"]),
                command=str(entry["command"]),
                args=[str(a) for a in entry.get("args") or []],
                env={str(k): str(v) for k, v in (entry.get("env") or {}).items()} or None,
                enabled_tools=[str(t) for t in entry["enabled_tools"]]
                if entry.get("enabled_tools")
                else None,
            )
        )

    common = {
        "policies": build_policies(spec, mcp_server_configs),
    }
    if spec.get("system_instructions"):
        common["system_instructions"] = str(spec["system_instructions"])
    if mcp_server_configs:
        common["mcp_servers"] = mcp_server_configs
    if spec.get("workspaces"):
        common["workspaces"] = [str(w) for w in spec["workspaces"]]
    if spec.get("conversation_id"):
        common["conversation_id"] = str(spec["conversation_id"])
        continuation = spec.get("session_continuation_mode") or "create_or_resume"
        common["session_continuation_mode"] = types.SessionContinuationMode(continuation)

    if mode == "litert":
        kwargs = {
            "model_path": str(spec["model_path"]),
            "backend": str(spec.get("backend") or "gpu"),
            "enable_speculative_decoding": bool(
                spec.get("enable_speculative_decoding")
            ),
        }
        if spec.get("cache_dir"):
            kwargs["cache_dir"] = str(spec["cache_dir"])
        return LiteRTAgentConfig(**kwargs, **common)
    if mode == "openai":
        return LocalOpenAIAgentConfig(
            model=str(spec["model"]),
            base_url=str(spec["base_url"]),
            **common,
        ).lightweight()
    if mode == "gemini":
        return LocalAgentConfig(
            model=str(spec["model"]),
            api_key=str(spec["api_key"]),
            **common,
        )
    raise ValueError(f"unknown mode: {mode!r} (expected litert | openai | gemini)")


async def run(spec):
    from google.antigravity import Agent, types

    config = build_config(spec)
    async with Agent(config=config) as agent:
        response = await agent.chat(str(spec["prompt"]))
        async for item in response:
            if isinstance(item, str):
                if item:
                    emit({"type": "chunk", "text": item})
            elif isinstance(item, types.ToolCall):
                event = {"type": "tool_call", "name": str(item.name)}
                if getattr(item, "server_name", None):
                    event["server_name"] = str(item.server_name)
                emit(event)
            elif isinstance(item, types.ToolResult):
                event = {"type": "tool_result", "name": str(item.name)}
                error = getattr(item, "error", None)
                if error:
                    event["error"] = str(error)
                emit(event)
            else:
                # StreamChunk variants: surface text-bearing chunks, ignore
                # the rest rather than crashing the turn on a new chunk type.
                text = getattr(item, "text", None)
                if isinstance(text, str) and text:
                    emit({"type": "chunk", "text": text})

        usage = getattr(response, "usage_metadata", None)
        if usage is not None:
            emit(
                {
                    "type": "usage",
                    "prompt_tokens": int(getattr(usage, "prompt_token_count", 0) or 0),
                    "completion_tokens": int(
                        getattr(usage, "candidates_token_count", 0) or 0
                    ),
                    "thoughts_tokens": int(
                        getattr(usage, "thoughts_token_count", 0) or 0
                    ),
                    "total_tokens": int(getattr(usage, "total_token_count", 0) or 0),
                }
            )
        done = {"type": "done"}
        conversation_id = getattr(agent, "conversation_id", None)
        if conversation_id:
            done["conversation_id"] = str(conversation_id)
        stop_reason = getattr(response, "stop_reason", None)
        if stop_reason:
            done["stop_reason"] = str(getattr(stop_reason, "value", stop_reason))
        emit(done)
    return 0


def main():
    raw = sys.stdin.read()
    try:
        spec = json.loads(raw)
    except (ValueError, TypeError) as exc:
        return fail(f"invalid job spec on stdin: {exc}")
    if not isinstance(spec, dict) or not spec.get("prompt"):
        return fail("job spec requires a non-empty prompt")
    try:
        import google.antigravity  # noqa: F401
    except ImportError:
        return fail(
            "google-antigravity is not installed in this Python interpreter; "
            "run `pip install google-antigravity==0.1.24` (Eluvix never "
            "bundles the SDK) or point harness.antigravitySdk.pythonPath at "
            "an interpreter that has it"
        )
    try:
        return asyncio.run(run(spec))
    except Exception as exc:  # noqa: BLE001 — reported as an error event
        return fail(f"{type(exc).__name__}: {exc}")


if __name__ == "__main__":
    sys.exit(main())
