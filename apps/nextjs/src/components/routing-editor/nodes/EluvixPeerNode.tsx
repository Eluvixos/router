"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import NodeHealthIndicator from '../NodeHealthIndicator';
import { Handle, Position, useReactFlow } from '@xyflow/react';
import type { EluvixPeerAuthMode, EluvixPeerConfig } from '@eluvixos/router-core/eluvix-peer';

interface DiscoveredModel {
  id: string;
  name?: string;
  size?: number | string;
  recipe?: string;
  ownedBy?: string;
  labels?: string[];
}

interface ProbedTlsInfo {
  fingerprintSha256: string;
  subject?: string;
  subjectAltName?: string;
  resolvedIp?: string;
}

export default function EluvixPeerNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [endpoint, setEndpoint] = useState<string>(data?.endpoint || 'https://10.0.0.50:3588');
  const [apiKey, setApiKey] = useState<string>(data?.apiKey || '');
  const [priority, setPriority] = useState<number>(data?.priority ?? 23);
  const [visionCapable, setVisionCapable] = useState<boolean>(data?.visionCapable ?? true);
  const [selectedModel, setSelectedModel] = useState<string>(data?.selectedModel || '*');
  const [models, setModels] = useState<string[]>(Array.isArray(data?.models) ? data.models : []);
  const [details, setDetails] = useState<DiscoveredModel[]>(
    Array.isArray(data?.modelDetails) ? data.modelDetails : []
  );
  const [status, setStatus] = useState<'idle' | 'checking' | 'online' | 'offline'>('idle');
  const [expanded, setExpanded] = useState<boolean>(false);
  const [probingTls, setProbingTls] = useState<boolean>(false);
  const [tlsInfo, setTlsInfo] = useState<ProbedTlsInfo | null>(null);
  const [tlsError, setTlsError] = useState<string | null>(null);

  const peerInit = (data?.eluvixPeer || {}) as EluvixPeerConfig;
  // Legacy 'admin-password' configs coerce to api-key (mode removed, C1).
  const [authMode, setAuthMode] = useState<EluvixPeerAuthMode>(
    peerInit.authMode === 'desktop-token' ? 'desktop-token' : 'api-key'
  );
  const [pendingPin, setPendingPin] = useState<string | null>(null);
  const [tlsFingerprintSha256, setTlsFingerprintSha256] = useState<string>(
    peerInit.tlsFingerprintSha256 || ''
  );
  const [allowSelfSignedLan, setAllowSelfSignedLan] = useState<boolean>(
    peerInit.allowSelfSignedLan ?? false
  );
  const [sovereignLocal, setSovereignLocal] = useState<boolean>(peerInit.sovereignLocal ?? true);
  const [excludeVirtualAliases, setExcludeVirtualAliases] = useState<boolean>(
    peerInit.excludeVirtualAliases ?? true
  );
  const [forwardEmbeddings, setForwardEmbeddings] = useState<boolean>(
    peerInit.forwardModalities?.embeddings !== false
  );
  const [forwardImages, setForwardImages] = useState<boolean>(
    peerInit.forwardModalities?.images !== false
  );
  const [forwardAudio, setForwardAudio] = useState<boolean>(
    peerInit.forwardModalities?.audio !== false
  );
  const [forwardRerank, setForwardRerank] = useState<boolean>(
    peerInit.forwardModalities?.rerank !== false
  );

  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  });

  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      setEndpoint(data.endpoint || 'https://10.0.0.50:3588');
      if (typeof data.apiKey === 'string') setApiKey(data.apiKey);
      setPriority(data.priority ?? 23);
      setVisionCapable(data.visionCapable ?? true);
      setSelectedModel(data.selectedModel || '*');
      if (Array.isArray(data.models)) setModels(data.models);
      if (Array.isArray(data.modelDetails)) setDetails(data.modelDetails);
      if (data.eluvixPeer) {
        setAuthMode(data.eluvixPeer.authMode === 'desktop-token' ? 'desktop-token' : 'api-key');
        setTlsFingerprintSha256(data.eluvixPeer.tlsFingerprintSha256 || '');
        setAllowSelfSignedLan(data.eluvixPeer.allowSelfSignedLan ?? false);
        setSovereignLocal(data.eluvixPeer.sovereignLocal ?? true);
        setExcludeVirtualAliases(data.eluvixPeer.excludeVirtualAliases ?? true);
        setForwardEmbeddings(data.eluvixPeer.forwardModalities?.embeddings !== false);
        setForwardImages(data.eluvixPeer.forwardModalities?.images !== false);
        setForwardAudio(data.eluvixPeer.forwardModalities?.audio !== false);
        setForwardRerank(data.eluvixPeer.forwardModalities?.rerank !== false);
      }
    }
  }

  const syncData = useCallback(
    (updates: Record<string, any>) => {
      if (dataRef.current) {
        Object.assign(dataRef.current, updates);
      }
      if (id) {
        updateNodeData(id, updates);
      }
    },
    [id, updateNodeData]
  );

  const buildPeerConfig = useCallback(
    (patch: Partial<EluvixPeerConfig> = {}): EluvixPeerConfig => {
      const current = (dataRef.current?.eluvixPeer || {}) as EluvixPeerConfig;
      const mergedModalities = {
        chat: true,
        embeddings: forwardEmbeddings,
        images: forwardImages,
        audio: forwardAudio,
        rerank: forwardRerank,
        ...(current.forwardModalities || {}),
        ...(patch.forwardModalities || {}),
      };
      return {
        ...current,
        authMode,
        tlsFingerprintSha256: tlsFingerprintSha256 || undefined,
        allowSelfSignedLan,
        sovereignLocal,
        excludeVirtualAliases,
        ...patch,
        forwardModalities: mergedModalities,
      };
    },
    [
      authMode,
      tlsFingerprintSha256,
      allowSelfSignedLan,
      sovereignLocal,
      excludeVirtualAliases,
      forwardEmbeddings,
      forwardImages,
      forwardAudio,
      forwardRerank,
    ]
  );

  const syncPeer = useCallback(
    (patch: Partial<EluvixPeerConfig>) => {
      syncData({ eluvixPeer: buildPeerConfig(patch) });
    },
    [buildPeerConfig, syncData]
  );

  const detectModels = useCallback(
    async (targetEndpoint = endpoint, targetKey = apiKey, peerOverride?: EluvixPeerConfig) => {
      const effectivePeer = peerOverride || buildPeerConfig();
      const ep = targetEndpoint.trim().toLowerCase();
      const isLoopback = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])([:/]|$)/.test(ep);
      if (ep.startsWith('http://') && !isLoopback) {
        setStatus('offline');
        setTlsError('Peer endpoint must use https:// (http:// only to loopback); credential not sent.');
        return;
      }
      if (
        ep.startsWith('https://') &&
        effectivePeer.allowSelfSignedLan &&
        !effectivePeer.tlsFingerprintSha256 &&
        !effectivePeer.caCertPem
      ) {
        setStatus('offline');
        setTlsError('Self-signed LAN trust requires a verified TLS pin or CA; probe and confirm the fingerprint first.');
        return;
      }
      setStatus('checking');
      try {
        const res = await fetch('/api/v1/detect-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: id || dataRef.current?.id || 'eluvix-gpu-peer',
            name: dataRef.current?.label || 'Remote Eluvix GPU Peer',
            type: 'eluvix',
            endpoint: targetEndpoint,
            apiKey: targetKey || undefined,
            eluvixPeer: peerOverride || buildPeerConfig(),
          }),
        });
        const json = await res.json();
        if (json.success && Array.isArray(json.models) && json.models.length > 0) {
          setModels(json.models.slice(0, 512));
          setDetails(json.details || []);
          setStatus('online');
          syncData({
            endpoint: targetEndpoint,
            models: json.models,
            modelDetails: json.details || [],
            status: 'online',
          });
        } else {
          setStatus('offline');
          syncData({ endpoint: targetEndpoint, status: 'offline' });
        }
      } catch {
        setStatus('offline');
        syncData({ endpoint: targetEndpoint, status: 'offline' });
      }
    },
    [endpoint, apiKey, id, buildPeerConfig, syncData]
  );

  const handleProbeAndPinTls = async () => {
    setProbingTls(true);
    setTlsError(null);
    try {
      const res = await fetch('/api/v1/detect-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: id || dataRef.current?.id || 'eluvix-gpu-peer',
          name: dataRef.current?.label || 'Remote Eluvix GPU Peer',
          type: 'eluvix',
          endpoint,
          probeTls: true, // probe-only: server returns fingerprint, sends no credential
          eluvixPeer: buildPeerConfig(),
        }),
      });
      const json = await res.json();
      if (json.tlsCertificate?.fingerprintSha256) {
        // Audit H1/L2: probing never auto-pins and never sends the
        // credential. The operator must verify the fingerprint against
        // the value shown on the GPU node and explicitly confirm —
        // especially on re-pin, where old and new are shown together.
        setPendingPin(String(json.tlsCertificate.fingerprintSha256));
        setTlsInfo(json.tlsCertificate);
      } else {
        setTlsError(json.tlsProbeError || json.error || 'Could not probe HTTPS certificate');
      }
    } catch (err: any) {
      setTlsError(err?.message || 'TLS certificate probe failed');
    } finally {
      setProbingTls(false);
    }
  };

  const handleConfirmPin = async () => {
    if (!pendingPin) return;
    const pin = pendingPin;
    setPendingPin(null);
    setTlsFingerprintSha256(pin);
    const nextPeer = buildPeerConfig({ tlsFingerprintSha256: pin });
    syncData({ eluvixPeer: nextPeer });
    await detectModels(endpoint, apiKey, nextPeer);
  };

  useEffect(() => {
    if (!apiKey && !dataRef.current?.apiKeyConfigured) return undefined;
    const timer = setTimeout(() => {
      void detectModels();
    }, 0);
    return () => clearTimeout(timer);
  }, [apiKey, detectModels]);

  return (
    <div className="bg-gray-900 border-2 border-indigo-400 rounded-lg p-3.5 min-w-[300px] max-w-[360px] shadow-2xl transition hover:shadow-indigo-500/15">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-indigo-400 -left-2" />

      {/* Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <NodeHealthIndicator serviceName="eluvix" liveTelemetry={data?.liveTelemetry} />
            <span className="text-xl">🛰️</span>
          </div>
          <div>
            <div className="font-bold text-indigo-300 text-sm">
              {data?.label || 'Remote Eluvix GPU Peer'}
            </div>
            <div className="text-[10px] text-gray-400 font-mono">
              Federated vLLM + Ollama (:3588)
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {status === 'checking' && (
            <span className="text-[10px] text-amber-300 bg-amber-500/20 px-2 py-0.5 rounded-full font-medium animate-pulse">
              Syncing
            </span>
          )}
          {status === 'online' && (
            <span className="text-[10px] text-emerald-300 bg-emerald-500/20 px-2 py-0.5 rounded-full font-medium">
              Linked ({models.length})
            </span>
          )}
          {status === 'offline' && (
            <span className="text-[10px] text-red-400 bg-red-500/20 px-2 py-0.5 rounded-full font-medium">
              Offline
            </span>
          )}
          <button
            onClick={() => detectModels(endpoint, apiKey)}
            title="Discover vLLM, Ollama, llama.cpp & ComfyUI models on remote Eluvix"
            className="nodrag p-1 text-gray-400 hover:text-indigo-300 hover:bg-gray-800 rounded-sm transition"
          >
            ↻
          </button>
        </div>
      </div>

      {/* Main Controls */}
      <div className="space-y-2 text-xs text-gray-300">
        <div>
          <label className="block text-[11px] font-semibold text-gray-400 mb-1">
            Remote Eluvix Gateway URL
          </label>
          <input
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-400 rounded-sm p-1.5 text-white font-mono text-[11px] outline-hidden transition"
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              syncData({ endpoint: e.target.value });
            }}
            placeholder="https://10.0.0.50:3588"
          />
        </div>

        <div className="grid grid-cols-5 gap-1.5">
          <div className="col-span-2">
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Auth Mode</label>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-400 rounded-sm p-1.5 text-white text-[11px] outline-hidden"
              value={authMode}
              onChange={(e) => {
                const nextMode = e.target.value as EluvixPeerAuthMode;
                setAuthMode(nextMode);
                syncPeer({ authMode: nextMode });
              }}
            >
              <option value="api-key">elx_ Key</option>
              <option value="desktop-token">Desktop :3001 (loopback only)</option>
            </select>
          </div>
          <div className="col-span-3">
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">
              Peer Credential
            </label>
            <input
              type="password"
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-400 rounded-sm p-1.5 text-white font-mono text-[11px] outline-hidden"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                syncData({ apiKey: e.target.value });
              }}
              placeholder={
                authMode === 'desktop-token' ? 'desktop token...' : 'elx_live_...'
              }
            />
          </div>
        </div>

        {/* Remote Discovered Models */}
        <div>
          <label className="block text-[11px] font-semibold text-gray-400 mb-1">
            Remote vLLM / Ollama Model
          </label>
          {models.length > 0 ? (
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-400 rounded-sm p-1.5 text-white text-xs outline-hidden cursor-pointer"
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value);
                syncData({ selectedModel: e.target.value });
              }}
            >
              <option value="*">All Remote GPU Models (*)</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <div className="p-1.5 rounded-sm bg-gray-950 border border-gray-800 text-[10px] text-gray-400 flex items-center justify-between">
              <span>Routes via remote Switchyard (*)</span>
              <button
                onClick={() => detectModels(endpoint, apiKey)}
                className="nodrag text-indigo-400 hover:underline font-medium"
              >
                Sync Models
              </button>
            </div>
          )}
          {details.length > 0 && (
            <div className="mt-1 text-[10px] text-gray-400 truncate font-mono">
              Synced: {details.slice(0, 3).map((d) => d.id).join(', ')}
              {details.length > 3 ? ` +${details.length - 3}` : ''}
            </div>
          )}
        </div>

        {/* TLS Pinning & Federation Controls */}
        <div className="bg-gray-950/90 border border-gray-800 rounded-sm p-2 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
              TLS Pin &amp; Federation
            </span>
            <div className="flex items-center gap-2">
              {endpoint.trim().toLowerCase().startsWith('https://') && (
                <button
                  type="button"
                  disabled={probingTls}
                  onClick={handleProbeAndPinTls}
                  className="nodrag text-[10px] px-1.5 py-0.5 rounded-sm bg-indigo-500/20 text-indigo-300 hover:bg-indigo-500/30 border border-indigo-500/40 transition"
                >
                  {probingTls ? 'Probing...' : tlsFingerprintSha256 ? 'Re-Pin TLS' : 'Probe & Pin TLS'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setExpanded(!expanded)}
                className="nodrag text-[10px] text-indigo-400 hover:text-indigo-300"
              >
                {expanded ? 'Hide' : 'Configure'}
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between text-[10px]">
            <span className="text-emerald-400 font-mono">
              {sovereignLocal ? '✓ Sovereign LAN/GPU ($0.00)' : 'Metered Peer'}
            </span>
            <span className="text-gray-400 font-mono">
              {tlsFingerprintSha256
                ? `SHA256 ${tlsFingerprintSha256.replace(/[^0-9A-Fa-f]/g, '').slice(0, 10).toUpperCase()}…`
                : allowSelfSignedLan
                  ? 'Pin/CA required'
                  : 'System CA'}
            </span>
          </div>

          {tlsError && <div className="text-[10px] text-amber-400 font-mono">{tlsError}</div>}
          {tlsInfo && !pendingPin && (
            <div className="text-[9px] text-emerald-300/90 font-mono truncate">
              Pinned {tlsInfo.resolvedIp || ''}: {tlsInfo.subject || 'X.509 Leaf'}
            </div>
          )}
          {pendingPin && (
            <div className="text-[9px] text-amber-300 font-mono space-y-1">
              <div className="break-all">
                Probed fingerprint: {pendingPin}
                {tlsFingerprintSha256 && tlsFingerprintSha256 !== pendingPin
                  ? ` (replaces current pin ${tlsFingerprintSha256})`
                  : ''}
              </div>
              <div>Verify this matches the fingerprint shown on the GPU node before confirming. No credential has been sent.</div>
              <div className="flex gap-1.5">
                <button type="button" onClick={handleConfirmPin} className="nodrag px-1.5 py-0.5 rounded-sm bg-amber-500/20 border border-amber-500/40">
                  Confirm pin
                </button>
                <button type="button" onClick={() => setPendingPin(null)} className="nodrag px-1.5 py-0.5 rounded-sm bg-gray-800 border border-gray-700">
                  Cancel
                </button>
              </div>
            </div>
          )}

          {expanded && (
            <div className="pt-1.5 border-t border-gray-800 space-y-2 text-[10px]">
              <div>
                <label className="block text-[10px] text-gray-400 mb-0.5">
                  SHA-256 Leaf / SPKI Fingerprint Pin (Optional)
                </label>
                <input
                  className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1.5 py-1 text-white font-mono text-[10px]"
                  value={tlsFingerprintSha256}
                  onChange={(e) => {
                    setTlsFingerprintSha256(e.target.value);
                    syncPeer({ tlsFingerprintSha256: e.target.value || undefined });
                  }}
                  placeholder="AA:BB:CC:... or 64-char hex"
                />
              </div>

              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowSelfSignedLan}
                  onChange={(e) => {
                    setAllowSelfSignedLan(e.target.checked);
                    syncPeer({ allowSelfSignedLan: e.target.checked });
                  }}
                  className="nodrag rounded-xs"
                />
                <span>Trust mkcert / self-signed TLS on private LAN only with the pin/CA above</span>
              </label>

              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={sovereignLocal}
                  onChange={(e) => {
                    setSovereignLocal(e.target.checked);
                    syncPeer({ sovereignLocal: e.target.checked });
                  }}
                  className="nodrag rounded-xs"
                />
                <span>Sovereign operator GPU ($0.00 &amp; local-only airgap eligible)</span>
              </label>

              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={excludeVirtualAliases}
                  onChange={(e) => {
                    setExcludeVirtualAliases(e.target.checked);
                    syncPeer({ excludeVirtualAliases: e.target.checked });
                  }}
                  className="nodrag rounded-xs"
                />
                <span>Filter remote virtual alias (&quot;auto&quot;) during sync</span>
              </label>

              <div className="grid grid-cols-2 gap-1.5 pt-1">
                <div>
                  <label className="block text-[9px] text-gray-400">Priority</label>
                  <input
                    type="number"
                    className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1.5 py-0.5 text-white font-mono"
                    value={priority}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10) || 23;
                      setPriority(val);
                      syncData({ priority: val });
                    }}
                  />
                </div>
                <label className="flex items-center gap-1.5 pt-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={visionCapable}
                    onChange={(e) => {
                      setVisionCapable(e.target.checked);
                      syncData({ visionCapable: e.target.checked });
                    }}
                    className="nodrag rounded-xs"
                  />
                  <span>Vision Capable</span>
                </label>
              </div>

              <div className="pt-1 border-t border-gray-800/80">
                <div className="text-[9px] text-gray-400 mb-1 uppercase font-semibold">
                  Forwarded Modalities
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={forwardEmbeddings}
                      onChange={(e) => {
                        setForwardEmbeddings(e.target.checked);
                        syncPeer({
                          forwardModalities: {
                            chat: true,
                            embeddings: e.target.checked,
                            images: forwardImages,
                            audio: forwardAudio,
                            rerank: forwardRerank,
                          },
                        });
                      }}
                      className="nodrag"
                    />
                    <span>Embeddings</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={forwardImages}
                      onChange={(e) => {
                        setForwardImages(e.target.checked);
                        syncPeer({
                          forwardModalities: {
                            chat: true,
                            embeddings: forwardEmbeddings,
                            images: e.target.checked,
                            audio: forwardAudio,
                            rerank: forwardRerank,
                          },
                        });
                      }}
                      className="nodrag"
                    />
                    <span>ComfyUI Images</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={forwardAudio}
                      onChange={(e) => {
                        setForwardAudio(e.target.checked);
                        syncPeer({
                          forwardModalities: {
                            chat: true,
                            embeddings: forwardEmbeddings,
                            images: forwardImages,
                            audio: e.target.checked,
                            rerank: forwardRerank,
                          },
                        });
                      }}
                      className="nodrag"
                    />
                    <span>Whisper / TTS</span>
                  </label>
                  <label className="flex items-center gap-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={forwardRerank}
                      onChange={(e) => {
                        setForwardRerank(e.target.checked);
                        syncPeer({
                          forwardModalities: {
                            chat: true,
                            embeddings: forwardEmbeddings,
                            images: forwardImages,
                            audio: forwardAudio,
                            rerank: e.target.checked,
                          },
                        });
                      }}
                      className="nodrag"
                    />
                    <span>Rerank</span>
                  </label>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      <Handle type="source" position={Position.Right} className="w-3.5 h-3.5 bg-indigo-400 -right-2" />
    </div>
  );
}
