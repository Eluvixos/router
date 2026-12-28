"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { Handle, Position, useReactFlow } from '@xyflow/react';
import { DEFAULT_ZTAGENT_CONFIG, type ZtAgentMode } from '@eluvixos/router-core/ztagent-types';

export default function ZtAgentNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [mode, setMode] = useState<ZtAgentMode>(data?.mode || DEFAULT_ZTAGENT_CONFIG.mode);
  const [signatureScan, setSignatureScan] = useState<boolean>(data?.signatureScan !== false);
  const [maxBlocksPer24h, setMaxBlocksPer24h] = useState<number>(
    Number(data?.containment?.maxBlocksPer24h ?? DEFAULT_ZTAGENT_CONFIG.containment.maxBlocksPer24h)
  );
  const [enabled, setEnabled] = useState<boolean>(data?.enabled === true);
  const [opaEnabled, setOpaEnabled] = useState<boolean>(Boolean(data?.opa?.enabled));
  const [opaUrl, setOpaUrl] = useState<string>(
    String(data?.opa?.url || DEFAULT_ZTAGENT_CONFIG.opa?.url || '')
  );
  const [opaFailClosed, setOpaFailClosed] = useState<boolean>(data?.opa?.failClosed !== false);
  const [sidecarEnabled, setSidecarEnabled] = useState<boolean>(Boolean(data?.sidecar?.enabled));
  const [sidecarEndpoint, setSidecarEndpoint] = useState<string>(
    String(data?.sidecar?.endpoint || DEFAULT_ZTAGENT_CONFIG.sidecar?.endpoint || 'http://127.0.0.1:8090')
  );

  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      if (data.mode !== undefined) setMode(data.mode);
      if (data.signatureScan !== undefined) setSignatureScan(data.signatureScan !== false);
      if (data.containment?.maxBlocksPer24h !== undefined) {
        setMaxBlocksPer24h(Number(data.containment.maxBlocksPer24h));
      }
      if (data.enabled !== undefined) setEnabled(data.enabled === true);
      if (data.opa?.enabled !== undefined) setOpaEnabled(Boolean(data.opa.enabled));
      if (data.opa?.url !== undefined) setOpaUrl(String(data.opa.url));
      if (data.opa?.failClosed !== undefined) setOpaFailClosed(data.opa.failClosed !== false);
      if (data.sidecar?.enabled !== undefined) setSidecarEnabled(Boolean(data.sidecar.enabled));
      if (data.sidecar?.endpoint !== undefined) setSidecarEndpoint(String(data.sidecar.endpoint));
    }
  }

  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  });

  useEffect(() => {
    if (!data || !id) return;
    const missing: Record<string, unknown> = {};
    if (!data.mode) missing.mode = mode;
    if (data.signatureScan === undefined) missing.signatureScan = signatureScan;
    if (!data.containment) {
      missing.containment = {
        enabled: true,
        maxBlocksPer24h,
        autoContainOnCritical: true,
      };
    }
    if (Object.keys(missing).length > 0) updateNodeData(id, missing);
  }, [data, id, updateNodeData, mode, signatureScan, maxBlocksPer24h]);

  const syncData = useCallback(
    (updated: Record<string, unknown>) => {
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
    <div className="bg-gray-900 border-2 border-rose-500 rounded-lg p-3.5 min-w-[285px] max-w-[330px] shadow-2xl transition hover:shadow-rose-500/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-rose-500 -left-2" />

      {/* Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-1.5">
          <span className="text-lg">🔒</span>
          <div>
            <div className="font-bold text-rose-400 text-sm">ZTAgent Zero-Trust Gate</div>
            <div className="text-[10px] text-gray-400 font-mono">Containment • Signatures • OPA</div>
          </div>
        </div>
        <span className="text-[10px] bg-rose-500/20 text-rose-300 px-1.5 py-0.5 rounded-sm font-mono uppercase">
          {mode}
        </span>
      </div>

      <div className="text-xs text-gray-300 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Enforcement Mode</label>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-rose-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden transition cursor-pointer"
              value={mode}
              onChange={(e) => {
                const val = e.target.value as ZtAgentMode;
                setMode(val);
                syncData({ mode: val });
              }}
            >
              <option value="enforced">🛑 Enforced (Block + Contain)</option>
              <option value="inline">⚠️ Inline (Block Only)</option>
              <option value="observe">👁️ Observe (Audit Only)</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">24h Containment Limit</label>
            <input
              type="number"
              min={1}
              max={1000}
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-rose-500 rounded-sm p-1.5 text-white text-[11px] font-mono outline-hidden"
              value={maxBlocksPer24h}
              onChange={(e) => {
                const val = Math.max(1, parseInt(e.target.value || '3', 10) || 3);
                setMaxBlocksPer24h(val);
                syncData({
                  containment: {
                    ...(dataRef.current?.containment || DEFAULT_ZTAGENT_CONFIG.containment),
                    maxBlocksPer24h: val,
                  },
                });
              }}
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5 pt-1 text-[10px]">
          <button
            type="button"
            className={`nodrag px-2 py-0.5 rounded-sm border transition ${
              enabled
                ? 'border-rose-500/70 bg-rose-950/50 text-rose-200'
                : 'border-gray-700 bg-gray-950 text-gray-400'
            }`}
            onClick={() => {
              const next = !enabled;
              setEnabled(next);
              syncData({ enabled: next });
            }}
          >
            {enabled ? '✓ Gate Enabled' : '○ Gate Disabled'}
          </button>
          <button
            type="button"
            className={`nodrag px-2 py-0.5 rounded-sm border transition ${
              signatureScan
                ? 'border-rose-500/70 bg-rose-950/50 text-rose-200'
                : 'border-gray-700 bg-gray-950 text-gray-400'
            }`}
            onClick={() => {
              const next = !signatureScan;
              setSignatureScan(next);
              syncData({ signatureScan: next });
            }}
          >
            {signatureScan ? '✓ Signatures' : '○ Signatures'}
          </button>
          <button
            type="button"
            className={`nodrag px-2 py-0.5 rounded-sm border transition ${
              opaEnabled
                ? 'border-amber-500/70 bg-amber-950/50 text-amber-200'
                : 'border-gray-700 bg-gray-950 text-gray-400'
            }`}
            onClick={() => {
              const next = !opaEnabled;
              setOpaEnabled(next);
              syncData({
                opa: {
                  ...(dataRef.current?.opa || DEFAULT_ZTAGENT_CONFIG.opa),
                  enabled: next,
                  url: opaUrl,
                  failClosed: opaFailClosed,
                },
              });
            }}
          >
            {opaEnabled ? '✓ OPA Rego' : '○ OPA Rego'}
          </button>
          <button
            type="button"
            className={`nodrag px-2 py-0.5 rounded-sm border transition ${
              sidecarEnabled
                ? 'border-sky-500/70 bg-sky-950/50 text-sky-200'
                : 'border-gray-700 bg-gray-950 text-gray-400'
            }`}
            onClick={() => {
              const next = !sidecarEnabled;
              setSidecarEnabled(next);
              syncData({
                sidecar: {
                  ...(dataRef.current?.sidecar || DEFAULT_ZTAGENT_CONFIG.sidecar),
                  enabled: next,
                  endpoint: sidecarEndpoint,
                },
              });
            }}
          >
            {sidecarEnabled ? '✓ Sidecar' : '○ Sidecar'}
          </button>
        </div>

        {opaEnabled && (
          <div className="space-y-1.5">
            <div>
              <label className="block text-[10px] font-semibold text-gray-400 mb-1">
                OPA Decision URL
              </label>
              <input
                type="text"
                className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-amber-500 rounded-sm px-2 py-1 text-[10px] font-mono text-amber-300 outline-hidden"
                value={opaUrl}
                onChange={(e) => {
                  const val = e.target.value;
                  setOpaUrl(val);
                  syncData({
                    opa: {
                      ...(dataRef.current?.opa || DEFAULT_ZTAGENT_CONFIG.opa),
                      enabled: true,
                      url: val,
                      failClosed: opaFailClosed,
                    },
                  });
                }}
                placeholder="http://127.0.0.1:8181/v1/data/ztagent/allow"
              />
            </div>
            <button
              type="button"
              className={`nodrag px-2 py-0.5 rounded-sm border transition text-[10px] ${
                opaFailClosed
                  ? 'border-amber-500/70 bg-amber-950/50 text-amber-200'
                  : 'border-gray-700 bg-gray-950 text-gray-400'
              }`}
              onClick={() => {
                const next = !opaFailClosed;
                setOpaFailClosed(next);
                syncData({
                  opa: {
                    ...(dataRef.current?.opa || DEFAULT_ZTAGENT_CONFIG.opa),
                    enabled: true,
                    url: opaUrl,
                    failClosed: next,
                  },
                });
              }}
            >
              {opaFailClosed ? '✓ OPA Fail-Closed' : '○ OPA Fail-Open'}
            </button>
          </div>
        )}

        {sidecarEnabled && (
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">ZTAgent Core Sidecar</label>
            <input
              type="text"
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-sky-500 rounded-sm px-2 py-1 text-[10px] font-mono text-sky-300 outline-hidden"
              value={sidecarEndpoint}
              onChange={(e) => {
                const val = e.target.value;
                setSidecarEndpoint(val);
                syncData({
                  sidecar: {
                    ...(dataRef.current?.sidecar || DEFAULT_ZTAGENT_CONFIG.sidecar),
                    enabled: true,
                    endpoint: val,
                  },
                });
              }}
              placeholder="http://127.0.0.1:8090"
            />
          </div>
        )}
      </div>

      <Handle type="source" position={Position.Right} className="w-3.5 h-3.5 bg-rose-500 -right-2" />
    </div>
  );
}
