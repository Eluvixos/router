"use client";

import { useState, useCallback, useRef, useEffect } from 'react';
import { Handle, Position, useReactFlow } from '@xyflow/react';

export default function HarnessNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [kind, setKind] = useState(data?.kind || 'trueforge');
  const [endpoint, setEndpoint] = useState(data?.endpoint || 'http://localhost:8790');
  const [agentId, setAgentId] = useState(data?.agentId || 'default');
  const [approvals, setApprovals] = useState(data?.approvals || data?.approvalPolicy || 'auto-approve-readonly');
  const [sessionMode, setSessionMode] = useState(data?.sessionMode || 'per-eluvix-session');
  const [locality, setLocality] = useState(
    data?.providerIsLocal === true ? 'local' : data?.providerIsLocal === false ? 'remote' : 'auto'
  );
  // CLI-spawn harnesses (ACP, Multica): the binary + extra args + workdir.
  // The compiler already emits these; the UI just never edited them.
  const [command, setCommand] = useState(
    typeof data?.command === 'string' ? data.command : Array.isArray(data?.command) ? data.command.join(' ') : ''
  );
  const [args, setArgs] = useState(
    Array.isArray(data?.args) ? data.args.join(' ') : ''
  );
  const [cwd, setCwd] = useState(data?.cwd || '');
  // Multica-only options, stored under data.multica (see compiler.ts).
  const [multicaWorkspaceId, setMulticaWorkspaceId] = useState(data?.multica?.workspaceId || '');
  const [multicaProfile, setMulticaProfile] = useState(data?.multica?.profile || '');
  const [multicaProject, setMulticaProject] = useState(data?.multica?.project || '');
  const [multicaIngestTranscripts, setMulticaIngestTranscripts] = useState(
    data?.multica?.ingestTranscripts === true
  );
  const [multicaIngestPollIntervalMs, setMulticaIngestPollIntervalMs] = useState(
    data?.multica?.ingestPollIntervalMs !== undefined ? String(data.multica.ingestPollIntervalMs) : ''
  );
  // Antigravity SDK options, stored under data.antigravitySdk (see compiler.ts).
  const [sdkMode, setSdkMode] = useState(data?.antigravitySdk?.mode || 'litert');
  const [sdkModelPath, setSdkModelPath] = useState(data?.antigravitySdk?.modelPath || '');
  const [sdkBackend, setSdkBackend] = useState(data?.antigravitySdk?.backend || 'gpu');
  const [sdkSpeculative, setSdkSpeculative] = useState(
    data?.antigravitySdk?.enableSpeculativeDecoding === true
  );
  const [sdkModel, setSdkModel] = useState(data?.antigravitySdk?.model || '');
  const [sdkBaseUrl, setSdkBaseUrl] = useState(data?.antigravitySdk?.baseUrl || '');
  const [sdkMcpEnabled, setSdkMcpEnabled] = useState(
    data?.antigravitySdk?.mcpEnabled === true
  );

  // Harness²-only options, stored under data.harness2 (see compiler.ts).
  const [harness2Home, setHarness2Home] = useState(data?.harness2?.home || '');
  const [harness2Executor, setHarness2Executor] = useState(data?.harness2?.executor || 'opencode');
  const [harness2SolverModel, setHarness2SolverModel] = useState(data?.harness2?.solverModel || '');
  const [harness2ImproverModel, setHarness2ImproverModel] = useState(data?.harness2?.improverModel || '');
  const [harness2K, setHarness2K] = useState(
    data?.harness2?.k !== undefined ? String(data.harness2.k) : ''
  );
  const [harness2Mode, setHarness2Mode] = useState(data?.harness2?.mode || 'parallel');

  // CrewsAIdarr (cai) options, stored under data.cai (see compiler.ts).
  const [caiRepoPath, setCaiRepoPath] = useState(data?.cai?.repoPath || '');
  const [caiModel, setCaiModel] = useState(data?.cai?.model || '');
  const [caiAllowShell, setCaiAllowShell] = useState(data?.cai?.allowShell === true);
  const [caiMcpEnabled, setCaiMcpEnabled] = useState(data?.cai?.mcpEnabled === true);


  // Keep local editable state in sync when the node data reference changes
  // (layout load, undo/redo, decompile). Adjusting state during render is the
  // React-sanctioned replacement for a resync effect: React discards this
  // render and re-renders with the new state before committing.
  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      if (data?.kind !== undefined) setKind(data.kind);
      if (data?.endpoint !== undefined) setEndpoint(data.endpoint);
      if (data?.agentId !== undefined) setAgentId(data.agentId);
      if (data?.approvals !== undefined || data?.approvalPolicy !== undefined) {
        setApprovals(data.approvals || data.approvalPolicy);
      }
      if (data?.sessionMode !== undefined) setSessionMode(data.sessionMode);
      if (data?.providerIsLocal !== undefined) {
        setLocality(data.providerIsLocal === true ? 'local' : data.providerIsLocal === false ? 'remote' : 'auto');
      }
      if (data?.command !== undefined) {
        setCommand(
          typeof data.command === 'string'
            ? data.command
            : Array.isArray(data.command)
              ? data.command.join(' ')
              : ''
        );
      }
      if (data?.args !== undefined) {
        setArgs(Array.isArray(data.args) ? data.args.join(' ') : '');
      }
      if (data?.cwd !== undefined) setCwd(data.cwd || '');
      if (data?.multica?.workspaceId !== undefined) setMulticaWorkspaceId(data.multica.workspaceId);
      if (data?.multica?.profile !== undefined) setMulticaProfile(data.multica.profile);
      if (data?.multica?.project !== undefined) setMulticaProject(data.multica.project);
      if (data?.multica?.ingestTranscripts !== undefined) {
        setMulticaIngestTranscripts(data.multica.ingestTranscripts === true);
      }
      if (data?.multica?.ingestPollIntervalMs !== undefined) {
        setMulticaIngestPollIntervalMs(String(data.multica.ingestPollIntervalMs));
      }
      if (data?.antigravitySdk?.mode !== undefined) setSdkMode(data.antigravitySdk.mode);
      if (data?.antigravitySdk?.modelPath !== undefined) setSdkModelPath(data.antigravitySdk.modelPath);
      if (data?.antigravitySdk?.backend !== undefined) setSdkBackend(data.antigravitySdk.backend);
      if (data?.antigravitySdk?.enableSpeculativeDecoding !== undefined) {
        setSdkSpeculative(data.antigravitySdk.enableSpeculativeDecoding === true);
      }
      if (data?.antigravitySdk?.model !== undefined) setSdkModel(data.antigravitySdk.model);
      if (data?.antigravitySdk?.baseUrl !== undefined) setSdkBaseUrl(data.antigravitySdk.baseUrl);
      if (data?.antigravitySdk?.mcpEnabled !== undefined) {
        setSdkMcpEnabled(data.antigravitySdk.mcpEnabled === true);
      }
      if (data?.harness2?.home !== undefined) setHarness2Home(data.harness2.home);
      if (data?.harness2?.executor !== undefined) setHarness2Executor(data.harness2.executor);
      if (data?.harness2?.solverModel !== undefined) setHarness2SolverModel(data.harness2.solverModel);
      if (data?.harness2?.improverModel !== undefined) {
        setHarness2ImproverModel(data.harness2.improverModel);
      }
      if (data?.harness2?.k !== undefined) setHarness2K(String(data.harness2.k));
      if (data?.harness2?.mode !== undefined) setHarness2Mode(data.harness2.mode);
      if (data?.cai?.repoPath !== undefined) setCaiRepoPath(data.cai.repoPath);
      if (data?.cai?.model !== undefined) setCaiModel(data.cai.model);
      if (data?.cai?.allowShell !== undefined) setCaiAllowShell(data.cai.allowShell === true);
      if (data?.cai?.mcpEnabled !== undefined) setCaiMcpEnabled(data.cai.mcpEnabled === true);
    }
  }

  const dataRef = useRef(data);
  // Keep the ref current after render; assigning it during render is what
  // react-hooks/refs forbids.
  useEffect(() => {
    dataRef.current = data;
  });

  const syncData = useCallback(
    (updated: any) => {
      if (dataRef.current) {
        Object.assign(dataRef.current, updated);
      }
      if (id) {
        updateNodeData(id, updated);
      }
    },
    [id, updateNodeData]
  );

  return (
    <div className="bg-gray-900 border-2 border-indigo-500 rounded-lg p-3.5 min-w-[280px] max-w-[320px] shadow-2xl transition hover:shadow-indigo-500/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-indigo-500 -left-2" />

      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-1.5">
          <span className="text-lg">⚙️</span>
          <div>
            <div className="font-bold text-indigo-400 text-sm">Agent Harness Runtime</div>
            <div className="text-[10px] text-gray-400 font-mono">TrueForge / OpenHands / Letta / A2A / ACP / Multica</div>
          </div>
        </div>
        <span className="text-[10px] bg-indigo-500/20 text-indigo-300 px-1.5 py-0.5 rounded-sm font-mono uppercase">
          {kind}
        </span>
      </div>

      <div className="text-xs text-gray-300 space-y-2.5">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Harness Kind</label>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
              value={kind}
              onChange={(e) => {
                const next = e.target.value;
                const defaultEndpoint =
                  next === 'trueforge'
                    ? 'trueforge://embedded'
                    : next === 'opencode'
                    ? 'opencode-eluvix://embedded'
                    : next === 'swe-agent'
                    ? 'swe-agent://embedded'
                    : next === 'cline'
                    ? 'cline://embedded'
                    : next === 'plandex'
                    ? 'plandex://embedded'
                    : next === 'acp'
                    ? 'acp://goose'
                    : next === 'openhands'
                    ? 'http://localhost:3000'
                    : next === 'mastra'
                    ? 'http://localhost:4111'
                    : next === 'letta'
                    ? 'http://localhost:8283'
                    : next === 'a2a'
                    ? 'http://localhost:8090'
                    : next === 'multica'
                    ? 'http://localhost:8080'
                    : next === 'antigravity-sdk'
                    ? 'antigravity-sdk://local'
                    : next === 'harness2'
                    ? 'harness2://deep'
                    : next === 'cai'
                    ? 'cai://local'
                    : 'http://localhost:8642/v1';
                setKind(next);
                setEndpoint(defaultEndpoint);
                syncData({
                  kind: next,
                  endpoint: defaultEndpoint,
                  ...(next === 'antigravity-sdk'
                    ? {
                        antigravitySdk: {
                          ...(dataRef.current?.antigravitySdk || {}),
                          mode: dataRef.current?.antigravitySdk?.mode || 'litert'
                        }
                      }
                    : {})
                });
              }}
            >
              <option value="opencode">Eluvix OpenCode Fork (:4096 / embedded)</option>
              <option value="trueforge">TrueForge (:8790 / embedded)</option>
              <option value="multica">Multica — dispatch to Multica agents (:8080)</option>
              <option value="antigravity-sdk">Antigravity SDK — Python agent (LiteRT / local OpenAI / Gemini)</option>
              <option value="harness2">Harness² — deep/batch recursive refinement</option>
              <option value="cai">CrewsAIdarr (cai) — driven coding runs in a git repo</option>
              <option value="swe-agent">SWE-agent ACI (embedded / :8792)</option>
              <option value="cline">Cline / Roo Headless (embedded / :8793)</option>
              <option value="plandex">Plandex DAG Sandbox (embedded / :8099)</option>
              <option value="openhands">OpenHands (:3000)</option>
              <option value="letta">Letta / MemGPT (:8283)</option>
              <option value="mastra">Mastra Agent (:4111)</option>
              <option value="a2a">A2A Protocol (:8090)</option>
              <option value="acp">ACP Stdio (Goose / opencode)</option>
              <option value="hermes">Hermes Agent (:8642)</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Tool Approval Policy</label>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
              value={approvals}
              onChange={(e) => {
                setApprovals(e.target.value);
                syncData({ approvals: e.target.value, approvalPolicy: e.target.value });
              }}
            >
              <option value="auto-approve-readonly">Read-Only Auto-Approve</option>
              <option value="read-only">Read-Only (Strict)</option>
              <option value="auto-deny">Strict Headless Auto-Deny</option>
              <option value="surface">Surface to Stream</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-[10px] font-semibold text-gray-400 mb-1">Endpoint / ACP URI</label>
          <input
            type="text"
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              syncData({ endpoint: e.target.value });
            }}
          />
        </div>

        <div>
          <label className="block text-[10px] font-semibold text-gray-400 mb-1">
            CLI Command (optional — binary override for ACP / Multica)
          </label>
          <input
            type="text"
            placeholder="multica"
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
            value={command}
            onChange={(e) => {
              const next = e.target.value;
              setCommand(next);
              syncData({ command: next.trim() ? next.trim() : undefined });
            }}
          />
          <div className="grid grid-cols-2 gap-2 mt-2">
            <input
              type="text"
              placeholder="Extra args (space-separated)"
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
              value={args}
              onChange={(e) => {
                const next = e.target.value;
                setArgs(next);
                syncData({
                  args: next.trim() ? next.trim().split(/\s+/) : undefined
                });
              }}
            />
            <input
              type="text"
              placeholder="Workdir (cwd, optional)"
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
              value={cwd}
              onChange={(e) => {
                const next = e.target.value;
                setCwd(next);
                syncData({ cwd: next.trim() ? next.trim() : undefined });
              }}
            />
          </div>
        </div>

        {kind === 'multica' && (
          <div className="rounded-sm border border-indigo-500/40 bg-indigo-500/5 p-2 space-y-2">
            <div className="text-[10px] font-semibold text-indigo-300">
              Multica dispatch — the operator-installed `multica` CLI talks to a separately
              deployed Multica server. Runs are review-gated (PR auto-complete off).
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">Workspace ID</label>
                <input
                  type="text"
                  placeholder="defaults to paperclip companyId"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={multicaWorkspaceId}
                  onChange={(e) => {
                    const next = e.target.value;
                    setMulticaWorkspaceId(next);
                    syncData({
                      multica: {
                        ...(dataRef.current?.multica || {}),
                        workspaceId: next.trim() ? next.trim() : undefined
                      }
                    });
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">CLI Profile</label>
                <input
                  type="text"
                  placeholder="--profile (optional)"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={multicaProfile}
                  onChange={(e) => {
                    const next = e.target.value;
                    setMulticaProfile(next);
                    syncData({
                      multica: {
                        ...(dataRef.current?.multica || {}),
                        profile: next.trim() ? next.trim() : undefined
                      }
                    });
                  }}
                />
              </div>
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">Project</label>
              <input
                type="text"
                placeholder="Multica project name (optional)"
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                value={multicaProject}
                onChange={(e) => {
                  const next = e.target.value;
                  setMulticaProject(next);
                  syncData({
                    multica: {
                      ...(dataRef.current?.multica || {}),
                      project: next.trim() ? next.trim() : undefined
                    }
                  });
                }}
              />
            </div>
            <p className="text-[10px] text-gray-500">
              Auth is the calling user&apos;s own Multica PAT (`mul_…`) on the upstream
              apiKey — never a shared token, never a run-scoped `mat_…` token.
            </p>
            <label className="flex items-start gap-2 text-[11px] text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                className="nodrag mt-0.5"
                checked={multicaIngestTranscripts}
                onChange={(e) => {
                  const next = e.target.checked;
                  setMulticaIngestTranscripts(next);
                  syncData({
                    multica: {
                      ...(dataRef.current?.multica || {}),
                      ingestTranscripts: next ? true : undefined
                    }
                  });
                }}
              />
              <span>
                Ingest run transcripts into memory once runs finish (opt-in).
                Every message is T5-scan-gated (injection blocked, PII
                redacted) and stored under the dispatching user only.
              </span>
            </label>
            {multicaIngestTranscripts && (
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                  Ingestion sweep interval (ms, default 60000)
                </label>
                <input
                  type="number"
                  min={10000}
                  max={600000}
                  step={1000}
                  placeholder="60000"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={multicaIngestPollIntervalMs}
                  onChange={(e) => {
                    const next = e.target.value;
                    setMulticaIngestPollIntervalMs(next);
                    const parsed = Number(next);
                    syncData({
                      multica: {
                        ...(dataRef.current?.multica || {}),
                        ingestPollIntervalMs:
                          next.trim() && Number.isFinite(parsed) ? parsed : undefined
                      }
                    });
                  }}
                />
              </div>
            )}
          </div>
        )}

        {kind === 'antigravity-sdk' && (
          <div className="rounded-sm border border-indigo-500/40 bg-indigo-500/5 p-2 space-y-2">
            <div className="text-[10px] font-semibold text-indigo-300">
              Antigravity SDK agent — Eluvix spawns the shipped Python runner under your
              Python with `google-antigravity==0.1.24` installed (never bundled). Tools
              are deny-by-default with read-only builtins allowed.
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">SDK Mode</label>
              <select
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
                value={sdkMode}
                onChange={(e) => {
                  const next = e.target.value;
                  setSdkMode(next);
                  syncData({
                    antigravitySdk: { ...(dataRef.current?.antigravitySdk || {}), mode: next }
                  });
                }}
              >
                <option value="litert">LiteRT checkpoint on-device (local)</option>
                <option value="openai">Local OpenAI server — Ollama / LM Studio (local)</option>
                <option value="gemini">Gemini cloud (apiKey on the upstream)</option>
              </select>
            </div>
            {sdkMode === 'litert' && (
              <>
                <div>
                  <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                    Model Path (.litertlm, absolute)
                  </label>
                  <input
                    type="text"
                    placeholder="~/.litert-lm/models/gemma4-26b/model.litertlm"
                    className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                    value={sdkModelPath}
                    onChange={(e) => {
                      const next = e.target.value;
                      setSdkModelPath(next);
                      syncData({
                        antigravitySdk: {
                          ...(dataRef.current?.antigravitySdk || {}),
                          modelPath: next.trim() ? next.trim() : undefined
                        }
                      });
                    }}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2 items-end">
                  <div>
                    <label className="block text-[10px] font-semibold text-gray-400 mb-1">Backend</label>
                    <select
                      className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
                      value={sdkBackend}
                      onChange={(e) => {
                        const next = e.target.value;
                        setSdkBackend(next);
                        syncData({
                          antigravitySdk: {
                            ...(dataRef.current?.antigravitySdk || {}),
                            backend: next
                          }
                        });
                      }}
                    >
                      <option value="gpu">GPU</option>
                      <option value="npu">NPU</option>
                    </select>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] text-gray-300 cursor-pointer pb-1.5">
                    <input
                      type="checkbox"
                      className="nodrag"
                      checked={sdkSpeculative}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setSdkSpeculative(next);
                        syncData({
                          antigravitySdk: {
                            ...(dataRef.current?.antigravitySdk || {}),
                            enableSpeculativeDecoding: next ? true : undefined
                          }
                        });
                      }}
                    />
                    <span>Speculative decoding</span>
                  </label>
                </div>
              </>
            )}
            {sdkMode !== 'litert' && (
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">Model</label>
                <input
                  type="text"
                  placeholder={sdkMode === 'gemini' ? 'gemini-2.5-flash' : 'gemma4:26b'}
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={sdkModel}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSdkModel(next);
                    syncData({
                      antigravitySdk: {
                        ...(dataRef.current?.antigravitySdk || {}),
                        model: next.trim() ? next.trim() : undefined
                      }
                    });
                  }}
                />
              </div>
            )}
            {sdkMode === 'openai' && (
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                  Base URL (unauthenticated local server)
                </label>
                <input
                  type="text"
                  placeholder="http://localhost:11434/v1"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={sdkBaseUrl}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSdkBaseUrl(next);
                    syncData({
                      antigravitySdk: {
                        ...(dataRef.current?.antigravitySdk || {}),
                        baseUrl: next.trim() ? next.trim() : undefined
                      }
                    });
                  }}
                />
                <p className="text-[10px] text-gray-500 mt-1">
                  The SDK cannot send auth headers, so pointing this at the Eluvix
                  gateway (:3588) or desktop (:3001) is refused — nested dispatch is
                  not supported in v1.
                </p>
              </div>
            )}
            <label className="flex items-start gap-2 text-[11px] text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                className="nodrag mt-0.5"
                checked={sdkMcpEnabled}
                onChange={(e) => {
                  const next = e.target.checked;
                  setSdkMcpEnabled(next);
                  syncData({
                    antigravitySdk: {
                      ...(dataRef.current?.antigravitySdk || {}),
                      mcpEnabled: next ? true : undefined
                    }
                  });
                }}
              />
              <span>
                Expose Eluvix MCP tools to the agent (read-only allowlist,
                identity-scoped to the requesting user).
              </span>
            </label>
          </div>
        )}

        {kind === 'harness2' && (
          <div className="rounded-sm border border-indigo-500/40 bg-indigo-500/5 p-2 space-y-2">
            <div className="text-[10px] font-semibold text-indigo-300">
              Harness² deep/batch tier — recursive harness refinement on the
              operator-installed Harness² checkout. Executor network is
              unrestricted upstream; Codex runs with sandbox disabled.
              Cloud-classified unless locality is asserted below.
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                Harness² Checkout (home)
              </label>
              <input
                type="text"
                placeholder="~/harness2 (pinned commit checkout)"
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                value={harness2Home}
                onChange={(e) => {
                  const next = e.target.value;
                  setHarness2Home(next);
                  syncData({
                    harness2: {
                      ...(dataRef.current?.harness2 || {}),
                      home: next.trim() ? next.trim() : undefined
                    }
                  });
                }}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">Executor</label>
                <select
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
                  value={harness2Executor}
                  onChange={(e) => {
                    const next = e.target.value;
                    setHarness2Executor(next);
                    syncData({
                      harness2: {
                        ...(dataRef.current?.harness2 || {}),
                        executor: next !== 'opencode' ? next : undefined
                      }
                    });
                  }}
                >
                  <option value="opencode">OpenCode (default)</option>
                  <option value="codex">Codex (sandbox disabled)</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                  Recursion k (1–5, default 1)
                </label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  step={1}
                  placeholder="1"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={harness2K}
                  onChange={(e) => {
                    const next = e.target.value;
                    setHarness2K(next);
                    const parsed = Number(next);
                    syncData({
                      harness2: {
                        ...(dataRef.current?.harness2 || {}),
                        k: next.trim() && Number.isFinite(parsed) ? parsed : undefined
                      }
                    });
                  }}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                  Solver Model
                </label>
                <input
                  type="text"
                  placeholder="eluvix/qwen2.5-coder"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={harness2SolverModel}
                  onChange={(e) => {
                    const next = e.target.value;
                    setHarness2SolverModel(next);
                    syncData({
                      harness2: {
                        ...(dataRef.current?.harness2 || {}),
                        solverModel: next.trim() ? next.trim() : undefined
                      }
                    });
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                  Improver Model
                </label>
                <input
                  type="text"
                  placeholder="defaults to solver"
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                  value={harness2ImproverModel}
                  onChange={(e) => {
                    const next = e.target.value;
                    setHarness2ImproverModel(next);
                    syncData({
                      harness2: {
                        ...(dataRef.current?.harness2 || {}),
                        improverModel: next.trim() ? next.trim() : undefined
                      }
                    });
                  }}
                />
              </div>
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">Mode</label>
              <select
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
                value={harness2Mode}
                onChange={(e) => {
                  const next = e.target.value;
                  setHarness2Mode(next);
                  syncData({
                    harness2: {
                      ...(dataRef.current?.harness2 || {}),
                      mode: next !== 'parallel' ? next : undefined
                    }
                  });
                }}
              >
                <option value="parallel">Parallel</option>
                <option value="sequential">Sequential</option>
              </select>
            </div>
            <p className="text-[10px] text-gray-500">
              Auth is a chat-scoped, spend-capped `elx_…` key on the upstream
              apiKey. It reaches the agent shell upstream — never an admin
              password or vendor key. Batch timeout defaults to 30m.
            </p>
          </div>
        )}

        {kind === 'cai' && (
          <div className="rounded-sm border border-teal-500/40 bg-teal-500/5 p-2 space-y-2">
            <div className="text-[10px] font-semibold text-teal-300">
              CrewsAIdarr (cai) driven run — one task per spawn in a real git
              repo, model calls through this gateway, diff returned for
              review. Nothing is committed automatically. Cloud-classified
              unless locality is asserted below.
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                Target Repo (required)
              </label>
              <input
                type="text"
                placeholder="~/src/my-repo"
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-teal-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                value={caiRepoPath}
                onChange={(e) => {
                  const next = e.target.value;
                  setCaiRepoPath(next);
                  syncData({
                    cai: {
                      ...(dataRef.current?.cai || {}),
                      repoPath: next.trim() ? next.trim() : undefined
                    }
                  });
                }}
              />
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                Model
              </label>
              <input
                type="text"
                placeholder="openai/auto (gateway picks)"
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-teal-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
                value={caiModel}
                onChange={(e) => {
                  const next = e.target.value;
                  setCaiModel(next);
                  syncData({
                    cai: {
                      ...(dataRef.current?.cai || {}),
                      model: next.trim() ? next.trim() : undefined
                    }
                  });
                }}
              />
            </div>
            <label className="flex items-center gap-2 text-[11px] text-gray-300">
              <input
                type="checkbox"
                className="nodrag"
                checked={caiAllowShell}
                onChange={(e) => {
                  const next = e.target.checked;
                  setCaiAllowShell(next);
                  syncData({
                    cai: {
                      ...(dataRef.current?.cai || {}),
                      allowShell: next ? true : undefined
                    }
                  });
                }}
              />
              Allow shell commands (default: file tools only, shell denied)
            </label>
            <label className="flex items-center gap-2 text-[11px] text-gray-300">
              <input
                type="checkbox"
                className="nodrag"
                checked={caiMcpEnabled}
                onChange={(e) => {
                  const next = e.target.checked;
                  setCaiMcpEnabled(next);
                  syncData({
                    cai: {
                      ...(dataRef.current?.cai || {}),
                      mcpEnabled: next ? true : undefined
                    }
                  });
                }}
              />
              Wire Eluvix MCP memory tools into driven runs
            </label>
            <p className="text-[10px] text-gray-500">
              Auth is a chat-scoped, spend-capped `elx_…` key on the upstream
              apiKey with its own owner — never an admin password or vendor
              key. Batch timeout defaults to 15m.
            </p>
          </div>
        )}


        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Agent Profile ID</label>
            <input
              type="text"
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
              value={agentId}
              onChange={(e) => {
                setAgentId(e.target.value);
                syncData({ agentId: e.target.value });
              }}
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Session Mode</label>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
              value={sessionMode}
              onChange={(e) => {
                setSessionMode(e.target.value);
                syncData({ sessionMode: e.target.value });
              }}
            >
              <option value="per-eluvix-session">Per Conversation</option>
              <option value="per-request">Stateless Per-Turn</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-[10px] font-semibold text-gray-400 mb-1">Provider Locality</label>
          <select
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
            value={locality}
            onChange={(e) => {
              const next = e.target.value;
              setLocality(next);
              syncData({
                providerIsLocal: next === 'local' ? true : next === 'remote' ? false : undefined
              });
            }}
          >
            <option value="auto">Auto (derive from endpoint)</option>
            <option value="local">Local (this machine / LAN)</option>
            <option value="remote">Remote (cloud-backed)</option>
          </select>
          <p className="text-[10px] text-gray-500 mt-1">
            Governs local-only egress and memory sharing. Auto treats ACP/CLI wrappers as remote.
          </p>
        </div>

        <div className="pt-2 border-t border-gray-800 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              if (typeof window !== 'undefined') {
                window.dispatchEvent(
                  new CustomEvent('eluvix:open-quick-harness', {
                    detail: {
                      nodeId: id,
                      kind,
                      endpoint,
                      agentId,
                      approvalPolicy: approvals,
                    },
                  })
                );
              }
            }}
            className="nodrag flex-1 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-[11px] py-1.5 px-2.5 rounded-sm transition flex items-center justify-center gap-1 shadow-sm"
          >
            <span>💬</span>
            <span>Quick Harness</span>
          </button>
          <a
            href={`/harness?kind=${encodeURIComponent(kind)}&endpoint=${encodeURIComponent(
              endpoint
            )}&agent=${encodeURIComponent(agentId)}&node=${encodeURIComponent(id || '')}`}
            className="nodrag bg-gray-800 hover:bg-gray-700 text-indigo-300 border border-gray-700 font-semibold text-[11px] py-1.5 px-2.5 rounded-sm transition flex items-center justify-center gap-1"
            title="Open in Full-Screen Deep Conversation Studio (/harness)"
          >
            <span>↗</span>
            <span>Studio</span>
          </a>
        </div>
      </div>

      <Handle type="source" position={Position.Right} id="output" className="w-3.5 h-3.5 bg-indigo-500 -right-2" />
    </div>
  );
}
