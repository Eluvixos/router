"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { Handle, Position, useReactFlow } from '@xyflow/react';
import {
  DEFAULT_SECRETARY_NODE_CONFIG,
  SECRETARY_SCOPE_IDS,
  type SecretaryAutonomyMode,
} from '@eluvixos/router-core/secretary-types';

export default function SecretaryPersonaNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [enabled, setEnabled] = useState<boolean>(data?.enabled !== false);
  const [timesStr, setTimesStr] = useState<string>(
    Array.isArray(data?.times) ? data.times.join(', ') : (DEFAULT_SECRETARY_NODE_CONFIG.times ?? ['08:00', '17:30']).join(', ')
  );
  const [timezone, setTimezone] = useState<string>(String(data?.timezone || 'UTC'));
  const [schedulerEnabled, setSchedulerEnabled] = useState<boolean>(Boolean(data?.schedulerEnabled));
  const [ttsVoice, setTtsVoice] = useState<string>(String(data?.ttsVoice || 'af_bella'));
  const [approvalsWriteEnabled, setApprovalsWriteEnabled] = useState<boolean>(Boolean(data?.approvalsWriteEnabled));
  const [approvalsDryRun, setApprovalsDryRun] = useState<boolean>(data?.approvalsDryRun !== false);
  const [caldavEnabled, setCaldavEnabled] = useState<boolean>(Boolean(data?.caldav?.enabled));
  const [caldavWriteEnabled, setCaldavWriteEnabled] = useState<boolean>(Boolean(data?.caldav?.writeEnabled));
  const [caldavUrl, setCaldavUrl] = useState<string>(String(data?.caldav?.collectionUrl || ''));
  const [defaultScope, setDefaultScope] = useState<string>(String(data?.defaultScope || 'personal'));
  const [delegateAutonomy, setDelegateAutonomy] = useState<SecretaryAutonomyMode>(
    (data?.autonomyPerTask?.delegate_create as SecretaryAutonomyMode) || 'prepare-and-tap'
  );
  const [autoRetentionEnabled, setAutoRetentionEnabled] = useState<boolean>(Boolean(data?.autoRetentionEnabled));

  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      if (data.enabled !== undefined) setEnabled(data.enabled !== false);
      if (Array.isArray(data.times)) setTimesStr(data.times.join(', '));
      if (data.timezone !== undefined) setTimezone(String(data.timezone));
      if (data.schedulerEnabled !== undefined) setSchedulerEnabled(Boolean(data.schedulerEnabled));
      if (data.ttsVoice !== undefined) setTtsVoice(String(data.ttsVoice));
      if (data.approvalsWriteEnabled !== undefined) setApprovalsWriteEnabled(Boolean(data.approvalsWriteEnabled));
      if (data.approvalsDryRun !== undefined) setApprovalsDryRun(data.approvalsDryRun !== false);
      if (data.caldav?.enabled !== undefined) setCaldavEnabled(Boolean(data.caldav.enabled));
      if (data.caldav?.writeEnabled !== undefined) setCaldavWriteEnabled(Boolean(data.caldav.writeEnabled));
      if (data.caldav?.collectionUrl !== undefined) setCaldavUrl(String(data.caldav.collectionUrl));
      if (data.defaultScope !== undefined) setDefaultScope(String(data.defaultScope || 'personal'));
      if (data.autonomyPerTask?.delegate_create !== undefined) {
        setDelegateAutonomy(data.autonomyPerTask.delegate_create as SecretaryAutonomyMode);
      }
      if (data.autoRetentionEnabled !== undefined) setAutoRetentionEnabled(Boolean(data.autoRetentionEnabled));
    }
  }

  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  });

  const syncData = useCallback(
    (updated: Record<string, unknown>) => {
      if (dataRef.current) Object.assign(dataRef.current, updated);
      if (id) updateNodeData(id, updated);
    },
    [id, updateNodeData]
  );

  return (
    <div className="bg-gray-900 border-2 border-indigo-400 rounded-lg p-3.5 min-w-[290px] max-w-[335px] shadow-2xl transition hover:shadow-indigo-400/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-indigo-400 -left-2" />

      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-1.5">
          <span className="text-lg">🎙️</span>
          <div>
            <div className="font-bold text-indigo-300 text-sm">Secretary Persona 2.0</div>
            <div className="text-[10px] text-gray-400 font-mono">Briefings • CalDAV • Approvals</div>
          </div>
        </div>
        <label className="flex items-center gap-1 text-[10px] font-mono text-indigo-200 cursor-pointer">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              setEnabled(e.target.checked);
              syncData({ enabled: e.target.checked });
            }}
          />
          {enabled ? 'ON' : 'OFF'}
        </label>
      </div>

      <div className="text-xs text-gray-300 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <div className="text-[10px] text-gray-400 mb-0.5">Times (HH:MM)</div>
            <input
              type="text"
              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm px-2 py-1 text-[11px] font-mono text-white"
              value={timesStr}
              onChange={(e) => {
                setTimesStr(e.target.value);
                const parsed = e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean);
                syncData({ times: parsed });
              }}
              placeholder="08:00, 17:30"
            />
          </div>
          <div>
            <div className="text-[10px] text-gray-400 mb-0.5">Timezone</div>
            <input
              type="text"
              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm px-2 py-1 text-[11px] font-mono text-white"
              value={timezone}
              onChange={(e) => {
                setTimezone(e.target.value);
                syncData({ timezone: e.target.value });
              }}
              placeholder="UTC"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <div className="text-[10px] text-gray-400 mb-0.5">TTS Voice</div>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm px-2 py-1 text-[11px] font-mono text-white"
              value={ttsVoice}
              onChange={(e) => {
                setTtsVoice(e.target.value);
                syncData({ ttsVoice: e.target.value });
              }}
            >
              <option value="af_bella">af_bella (Secretary)</option>
              <option value="af_heart">af_heart (Kokoro)</option>
              <option value="lessac">lessac (Piper)</option>
              <option value="alloy">alloy (OpenAI)</option>
            </select>
          </div>
          <label className="flex items-center gap-1.5 text-[10px] text-gray-300 mt-3.5 cursor-pointer">
            <input
              type="checkbox"
              checked={schedulerEnabled}
              onChange={(e) => {
                setSchedulerEnabled(e.target.checked);
                syncData({ schedulerEnabled: e.target.checked });
              }}
            />
            Scheduler
          </label>
        </div>

        <div className="grid grid-cols-2 gap-2 pt-1 border-t border-gray-800/80">
          <div>
            <div className="text-[10px] text-gray-400 mb-0.5">Default Scope</div>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm px-2 py-1 text-[10px] font-mono text-white"
              value={defaultScope}
              onChange={(e) => {
                setDefaultScope(e.target.value);
                syncData({ defaultScope: e.target.value });
              }}
            >
              {SECRETARY_SCOPE_IDS.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>
          <div>
            <div className="text-[10px] text-gray-400 mb-0.5">Delegate Autonomy</div>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm px-2 py-1 text-[10px] font-mono text-white"
              value={delegateAutonomy}
              onChange={(e) => {
                const mode = e.target.value as SecretaryAutonomyMode;
                setDelegateAutonomy(mode);
                syncData({
                  autonomyPerTask: {
                    ...(dataRef.current?.autonomyPerTask || {}),
                    delegate_create: mode,
                  },
                });
              }}
            >
              <option value="prepare-and-tap">prepare-and-tap</option>
              <option value="autonomous">autonomous</option>
              <option value="read-only">read-only</option>
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between pt-1 border-t border-gray-800/80 text-[10px]">
          <label className="flex items-center gap-1 cursor-pointer">
            <input
              type="checkbox"
              checked={approvalsWriteEnabled}
              onChange={(e) => {
                setApprovalsWriteEnabled(e.target.checked);
                syncData({ approvalsWriteEnabled: e.target.checked });
              }}
            />
            Write adapters
          </label>
          <label className="flex items-center gap-1 cursor-pointer">
            <input
              type="checkbox"
              checked={approvalsDryRun}
              onChange={(e) => {
                setApprovalsDryRun(e.target.checked);
                syncData({ approvalsDryRun: e.target.checked });
              }}
            />
            Dry-run
          </label>
          <label className="flex items-center gap-1 cursor-pointer" title="Daily per-scope memory retention">
            <input
              type="checkbox"
              checked={autoRetentionEnabled}
              onChange={(e) => {
                setAutoRetentionEnabled(e.target.checked);
                syncData({ autoRetentionEnabled: e.target.checked });
              }}
            />
            Auto-retain
          </label>
        </div>

        <div className="pt-1 border-t border-gray-800/80 space-y-1.5">
          <div className="flex items-center justify-between text-[10px]">
            <label className="flex items-center gap-1 cursor-pointer text-indigo-200">
              <input
                type="checkbox"
                checked={caldavEnabled}
                onChange={(e) => {
                  setCaldavEnabled(e.target.checked);
                  syncData({ caldav: { ...(dataRef.current?.caldav || {}), enabled: e.target.checked } });
                }}
              />
              CalDAV Sync
            </label>
            <label className="flex items-center gap-1 cursor-pointer">
              <input
                type="checkbox"
                checked={caldavWriteEnabled}
                onChange={(e) => {
                  setCaldavWriteEnabled(e.target.checked);
                  syncData({ caldav: { ...(dataRef.current?.caldav || {}), writeEnabled: e.target.checked } });
                }}
              />
              Bidirectional
            </label>
          </div>
          {caldavEnabled && (
            <input
              type="text"
              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm px-2 py-1 text-[10px] font-mono text-white"
              value={caldavUrl}
              onChange={(e) => {
                setCaldavUrl(e.target.value);
                syncData({ caldav: { ...(dataRef.current?.caldav || {}), collectionUrl: e.target.value } });
              }}
              placeholder="https://cal.example.com/dav/personal/"
            />
          )}
        </div>
      </div>

      <Handle type="source" position={Position.Right} className="w-3.5 h-3.5 bg-indigo-400 -right-2" />
    </div>
  );
}
