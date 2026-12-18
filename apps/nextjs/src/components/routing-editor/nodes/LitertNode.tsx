"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import NodeHealthIndicator from '../NodeHealthIndicator';
import { Handle, Position, useReactFlow } from '@xyflow/react';

interface DiscoveredModel {
  id: string;
  name?: string;
  size?: number | string;
  recipe?: string;
  ownedBy?: string;
  labels?: string[];
  contextLength?: number;
}

export default function LitertNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [endpoint, setEndpoint] = useState<string>(data?.endpoint || 'http://127.0.0.1:9379');
  const [priority, setPriority] = useState<number>(data?.priority ?? 25);
  const [selectedModel, setSelectedModel] = useState<string>(data?.selectedModel || '*');
  const [models, setModels] = useState<string[]>(data?.models || []);
  const [details, setDetails] = useState<DiscoveredModel[]>(data?.modelDetails || []);
  const [status, setStatus] = useState<'idle' | 'checking' | 'online' | 'offline'>('idle');
  const [search, setSearch] = useState<string>('');
  const [expanded, setExpanded] = useState<boolean>(false);

  const dataRef = useRef(data);
  // Keep the ref current after render; assigning it during render is what
  // react-hooks/refs forbids. Callbacks below read the latest node data
  // through this ref instead of closing over the `data` prop, so their
  // identity stays stable while still seeing current values.
  useEffect(() => {
    dataRef.current = data;
  });

  // Keep local editable state in sync when the node data reference changes
  // (layout load, undo/redo, decompile). Adjusting state during render is the
  // React-sanctioned replacement for a resync effect: React discards this
  // render and re-renders with the new state before committing.
  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      setEndpoint(data.endpoint || 'http://127.0.0.1:9379');
      setPriority(data.priority ?? 25);
      setSelectedModel(data.selectedModel || '*');
      if (Array.isArray(data.models)) setModels(data.models);
      if (Array.isArray(data.modelDetails)) setDetails(data.modelDetails);
    }
  }

  const syncData = useCallback((updates: Record<string, any>) => {
    if (dataRef.current) {
      Object.assign(dataRef.current, updates);
    }
    if (id) {
      updateNodeData(id, updates);
    }
  }, [id, updateNodeData]);

  const detectModels = useCallback(async (targetEndpoint = endpoint) => {
    setStatus('checking');
    try {
      const res = await fetch('/api/v1/detect-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: id || dataRef.current?.id || 'litert',
          name: 'LiteRT-LM Local',
          type: 'litert',
          endpoint: targetEndpoint
        })
      });

      const json = await res.json();
      if (json.success && Array.isArray(json.models) && json.models.length > 0) {
        setModels(json.models);
        setDetails(json.details || []);
        setStatus('online');
        syncData({
          endpoint: targetEndpoint,
          models: json.models,
          modelDetails: json.details || [],
          status: 'online'
        });
      } else {
        const preservedModels =
          Array.isArray(dataRef.current?.models) && dataRef.current.models.length > 0
            ? dataRef.current.models
            : [];
        setModels(preservedModels);
        setDetails([]);
        setStatus('offline');
        syncData({ endpoint: targetEndpoint, models: preservedModels, status: 'offline' });
      }
    } catch {
      const preservedModels =
        Array.isArray(dataRef.current?.models) && dataRef.current.models.length > 0
          ? dataRef.current.models
          : [];
      setModels(preservedModels);
      setDetails([]);
      setStatus('offline');
      syncData({ endpoint: targetEndpoint, models: preservedModels, status: 'offline' });
    }
  }, [endpoint, id, syncData]);

  // Initial detection. The probe is kicked off from a timer callback rather
  // than synchronously in the effect body, so no setState happens
  // synchronously in the effect. A zero-delay timer starts the probe before
  // the next paint, so the 'checking' feedback is unchanged.
  useEffect(() => {
    const timer = setTimeout(() => {
      void detectModels();
    }, 0);
    return () => clearTimeout(timer);
  }, [detectModels]);

  const handleEndpointChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setEndpoint(val);
    syncData({ endpoint: val });
  };

  const handlePriorityChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10) || 1;
    setPriority(val);
    syncData({ priority: val });
  };

  const handleModelSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    setSelectedModel(val);
    syncData({ selectedModel: val });
  };

  const filteredModels = models.filter(m => m.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="bg-gray-900 border-2 border-teal-500 rounded-lg p-3.5 min-w-[280px] max-w-[340px] shadow-2xl transition hover:shadow-teal-500/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-teal-500 -left-2" />
      
      {/* Node Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <NodeHealthIndicator serviceName="litert" liveTelemetry={data?.liveTelemetry} />
            <span className="text-xl">📱</span>
          </div>
          <div>
            <div className="font-bold text-teal-400 text-sm flex items-center gap-1.5">
              <span>{data?.label || 'LiteRT-LM Engine'}</span>
            </div>
            <div className="text-[10px] text-gray-400 font-mono">On-Device LiteRT-LM (litert-lm serve)</div>
          </div>
        </div>

        {/* Live Status Badge */}
        <div className="flex items-center gap-1.5">
          {status === 'checking' && (
            <span className="flex items-center gap-1 text-[10px] text-amber-400 bg-amber-500/20 px-2 py-0.5 rounded-full font-medium animate-pulse">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
              Scanning
            </span>
          )}
          {status === 'online' && (
            <span className="flex items-center gap-1 text-[10px] text-emerald-300 bg-emerald-500/20 px-2 py-0.5 rounded-full font-medium">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
              Online ({models.length})
            </span>
          )}
          {status === 'offline' && (
            <span className="flex items-center gap-1 text-[10px] text-red-400 bg-red-500/20 px-2 py-0.5 rounded-full font-medium">
              <span className="w-1.5 h-1.5 rounded-full bg-red-400"></span>
              Offline
            </span>
          )}
          <button
            onClick={() => detectModels(endpoint)}
            title="Rescan models"
            className="nodrag p-1 text-gray-400 hover:text-teal-400 hover:bg-gray-800 rounded-sm transition"
          >
            <svg className={`w-3.5 h-3.5 ${status === 'checking' ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </button>
        </div>
      </div>

      {/* Endpoint & Priority Config */}
      <div className="space-y-2.5 text-xs text-gray-300">
        <div>
          <label className="block text-[11px] font-semibold text-gray-400 mb-1">Local Server Endpoint</label>
          <input
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-teal-500 rounded-sm p-1.5 text-white font-mono text-[11px] outline-hidden transition"
            value={endpoint}
            onChange={handleEndpointChange}
            placeholder="http://127.0.0.1:9379"
          />
        </div>

        {/* Discovered Models Selector */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-[11px] font-semibold text-gray-400">Active Routing Model</label>
            {models.length > 0 && (
              <span className="text-[10px] text-teal-400 font-mono">{models.length} discovered</span>
            )}
          </div>

          {models.length > 0 ? (
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-teal-500 rounded-sm p-1.5 text-white text-xs outline-hidden transition cursor-pointer"
              value={selectedModel}
              onChange={handleModelSelect}
            >
              <option value="*">🌟 Serve All Models (*) Universal Fallback</option>
              {models.map(m => {
                const detail = details.find(d => d.id === m);
                const tag = detail?.recipe ? ` [${detail.recipe}]` : '';
                const size = detail?.size ? ` (${detail.size})` : '';
                return (
                  <option key={m} value={m}>
                    {m}{tag}{size}
                  </option>
                );
              })}
            </select>
          ) : (
            <div className="p-2 rounded-sm bg-gray-950 border border-gray-800 text-[11px] text-gray-400 flex items-center justify-between">
              <span>{status === 'checking' ? 'Querying LiteRT-LM API...' : 'No models detected on port 9379 — is `litert-lm serve` running?'}</span>
              <button
                onClick={() => detectModels(endpoint)}
                className="nodrag text-teal-400 hover:underline text-[10px]"
              >
                Scan
              </button>
            </div>
          )}
        </div>

        {/* Discovered Models Badges / List */}
        {models.length > 0 && (
          <div className="bg-gray-950/80 rounded-sm border border-gray-800 p-2">
            <div className="flex justify-between items-center mb-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">Discovered Models</span>
              <button
                onClick={() => setExpanded(!expanded)}
                className="nodrag text-[10px] text-teal-400 hover:text-teal-300"
              >
                {expanded ? 'Collapse' : `View All (${models.length})`}
              </button>
            </div>

            {expanded && (
              <input
                className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1.5 py-1 text-white text-[10px] mb-1.5 outline-hidden"
                placeholder="Filter models..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            )}

            <div className={`space-y-1 overflow-y-auto ${expanded ? 'max-h-40' : 'max-h-20'}`}>
              {(expanded ? filteredModels : models.slice(0, 3)).map(m => {
                const detail = details.find(d => d.id === m);
                return (
                  <div
                    key={m}
                    onClick={() => {
                      setSelectedModel(m);
                      syncData({ selectedModel: m });
                    }}
                    className={`nodrag text-[10px] p-1 rounded-sm flex items-center justify-between cursor-pointer transition ${
                      selectedModel === m ? 'bg-teal-500/20 border border-teal-500 text-teal-200' : 'bg-gray-900/60 hover:bg-gray-800 text-gray-300'
                    }`}
                  >
                    <span className="font-mono truncate max-w-[170px]" title={m}>{m}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {detail?.recipe && (
                        <span className="text-[9px] bg-teal-950 text-teal-400 border border-teal-800/60 px-1 rounded-sm">
                          {detail.recipe}
                        </span>
                      )}
                      {detail?.size && (
                        <span className="text-[9px] text-gray-400">
                          {detail.size}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Priority Slider */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-[11px] font-semibold text-gray-400">Router Priority</label>
            <span className="text-[11px] font-mono text-teal-400">{priority}</span>
          </div>
          <input
            type="range"
            min="1"
            max="50"
            step="1"
            className="nodrag w-full accent-teal-500 cursor-pointer"
            value={priority}
            onChange={handlePriorityChange}
          />
        </div>
      </div>

      <Handle type="source" position={Position.Right} className="w-3.5 h-3.5 bg-teal-500 -right-2" />
    </div>
  );
}
