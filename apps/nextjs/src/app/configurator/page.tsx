'use client';

import { useState, useEffect, useMemo } from 'react';
import Link from 'next/link';

interface ModelMetadata {
  id: string;
  name: string;
  contextLimit: number;
  outputLimit: number;
  provider: string;
  isFrontier?: boolean;
  isCode?: boolean;
}

interface ServerData {
  server: {
    hostname: string;
    httpsPort: number;
    httpPort: number;
    httpsBaseUrl: string;
    httpBaseUrl: string;
    rootCaPath: string | null;
  };
  auth: {
    authFile: string;
  };
  clients: {
    opencode: {
      installed: boolean;
      configPath: string;
    };
    continue: {
      installed: boolean;
      configPath: string;
    };
  };
  models: ModelMetadata[];
  upstreamsCount: number;
}

interface ScopedApiKeyEntry {
  id: string;
  key: string;
  keyPrefix?: string;
  label: string;
  origin: string;
  userId: string;
  role?: string;
  scopes?: string[];
  expiresAt?: string;
  maxDailySpendUsd?: number;
  rpm?: number;
  paperclip?: {
    companyIds?: string[];
    agentIds?: string[];
    maxTier?: string;
    maxCostPer1kUsd?: number;
    allowUnsignedContext?: boolean;
    hmacSecret?: string;
  };
  createdAt: string;
}

export default function ConfiguratorPage() {
  const [data, setData] = useState<ServerData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [protocol, setProtocol] = useState<'https' | 'http'>('https');
  const [showApiKey, setShowApiKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'opencode' | 'continue' | 'cursor' | 'cai' | 'cline' | 'python' | 'env' | 'keys'>('opencode');
  const [scopedKeys, setScopedKeys] = useState<ScopedApiKeyEntry[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [newlyMintedKey, setNewlyMintedKey] = useState<{ label: string; key: string } | null>(null);
  const [keyLabel, setKeyLabel] = useState('Paperclip Agent Key');
  const [keyScopes, setKeyScopes] = useState<string[]>(['chat', 'paperclip']);
  const [keyCompanyIds, setKeyCompanyIds] = useState('');
  const [keyMaxTier, setKeyMaxTier] = useState('');
  const [keyMaxCostPer1k, setKeyMaxCostPer1k] = useState('');
  const [keyRpm, setKeyRpm] = useState('');
  const [keyDailySpend, setKeyDailySpend] = useState('');
  const [keyHmacSecret, setKeyHmacSecret] = useState('');
  const [keyAllowUnsigned, setKeyAllowUnsigned] = useState(false);
  const [mintingKey, setMintingKey] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [customLimits, setCustomLimits] = useState<Record<string, { context: number; output: number }>>({});
  const [searchFilter, setSearchFilter] = useState('');
  const [applyState, setApplyState] = useState<{ [client: string]: { loading: boolean; message: string | null; error?: boolean } }>({});

  const fetchData = async () => {
    try {
      const res = await fetch('/api/v1/configurator/data');
      const json = await res.json();
      if (json.success && json.data) {
        setData(json.data);
        // Default selection: select all models initially
        const ids = new Set<string>();
        const limits: Record<string, { context: number; output: number }> = {};
        json.data.models.forEach((m: ModelMetadata) => {
          ids.add(m.id);
          limits[m.id] = { context: m.contextLimit, output: m.outputLimit };
        });
        setSelectedIds(ids);
        setCustomLimits(limits);
      }
    } catch (err) {
      console.error('Failed to load configurator data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const fetchKeys = async () => {
    setKeysLoading(true);
    setKeysError(null);
    try {
      const res = await fetch('/api/v1/keys');
      const json = await res.json();
      if (!res.ok) {
        setKeysError(json?.error?.message || `HTTP ${res.status}`);
      } else {
        setScopedKeys(Array.isArray(json.data) ? json.data : []);
      }
    } catch (err: any) {
      setKeysError(err?.message || 'Failed to load scoped keys');
    } finally {
      setKeysLoading(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'keys') {
      fetchKeys();
    }
  }, [activeTab]);

  const toggleKeyScope = (scope: string) => {
    setKeyScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const handleMintKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setMintingKey(true);
    setKeysError(null);
    try {
      const companyIds = keyCompanyIds
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const paperclip: Record<string, unknown> = {};
      if (companyIds.length > 0) paperclip.companyIds = companyIds;
      if (keyMaxTier) paperclip.maxTier = keyMaxTier;
      if (keyMaxCostPer1k.trim() && Number.isFinite(Number(keyMaxCostPer1k))) {
        paperclip.maxCostPer1kUsd = Number(keyMaxCostPer1k);
      }
      if (keyHmacSecret.trim()) paperclip.hmacSecret = keyHmacSecret.trim();
      if (keyAllowUnsigned) paperclip.allowUnsignedContext = true;

      const payload: Record<string, unknown> = {
        label: keyLabel.trim() || 'Paperclip Agent Key',
        origin: keyScopes.includes('paperclip') ? 'harness' : 'client',
        scopes: keyScopes.length > 0 ? keyScopes : ['chat'],
        ...(keyRpm.trim() && Number(keyRpm) > 0 ? { rpm: Number(keyRpm) } : {}),
        ...(keyDailySpend.trim() && Number(keyDailySpend) >= 0
          ? { maxDailySpendUsd: Number(keyDailySpend) }
          : {}),
        ...(Object.keys(paperclip).length > 0 ? { paperclip } : {}),
      };

      const res = await fetch('/api/v1/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setKeysError(json?.error?.message || `Failed to mint key (HTTP ${res.status})`);
        return;
      }
      if (typeof json.key === 'string') {
        setNewlyMintedKey({ label: json.label || keyLabel, key: json.key });
      }
      setKeyHmacSecret('');
      await fetchKeys();
    } catch (err: any) {
      setKeysError(err?.message || 'Failed to mint key');
    } finally {
      setMintingKey(false);
    }
  };

  const handleRevokeKey = async (id: string) => {
    setKeysError(null);
    try {
      const res = await fetch(`/api/v1/keys?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        setKeysError(json?.error?.message || `Failed to revoke key (HTTP ${res.status})`);
        return;
      }
      await fetchKeys();
    } catch (err: any) {
      setKeysError(err?.message || 'Failed to revoke key');
    }
  };

  const handleRefreshUpstreams = async () => {
    setRefreshing(true);
    setRefreshMessage('Scanning upstreams for live models...');
    try {
      const res = await fetch('/api/v1/detect-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true })
      });
      const json = await res.json();
      if (json.success) {
        await fetchData();
        setRefreshMessage('✓ Upstream models re-scanned and synchronized!');
      } else {
        setRefreshMessage(`Scan notice: ${json.error || 'Check active nodes'}`);
      }
    } catch (err: any) {
      setRefreshMessage(`Scan error: ${err.message}`);
    } finally {
      setRefreshing(false);
      setTimeout(() => setRefreshMessage(null), 4000);
    }
  };

  const currentBaseUrl = useMemo(() => {
    if (!data) return 'https://127.0.0.1:3588/api/v1';
    return protocol === 'https' ? data.server.httpsBaseUrl : data.server.httpBaseUrl;
  }, [data, protocol]);

  // The data API no longer returns the admin password (audit L-1); the
  // manual-setup snippets below use a placeholder the operator replaces
  // — or, better, they use "Apply" above, which writes a scoped per-client
  // key into the client config automatically.
  const apiKey = 'YOUR_ELUVIX_API_KEY';

  const selectedModelsList = useMemo(() => {
    if (!data) return [];
    return data.models
      .filter((m) => selectedIds.has(m.id))
      .map((m) => {
        const lim = customLimits[m.id] || { context: m.contextLimit, output: m.outputLimit };
        return {
          ...m,
          contextLimit: lim.context,
          outputLimit: lim.output,
        };
      });
  }, [data, selectedIds, customLimits]);

  const filteredModels = useMemo(() => {
    if (!data) return [];
    if (!searchFilter.trim()) return data.models;
    const q = searchFilter.toLowerCase();
    return data.models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q)
    );
  }, [data, searchFilter]);

  const toggleModel = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setSelectedIds(next);
  };

  const selectPreset = (type: 'all' | 'recommended' | 'code' | 'none') => {
    if (!data) return;
    if (type === 'all') {
      setSelectedIds(new Set(data.models.map((m) => m.id)));
    } else if (type === 'none') {
      setSelectedIds(new Set());
    } else if (type === 'recommended') {
      const rec = data.models
        .filter((m) => m.id === 'auto' || m.isFrontier || m.isCode || m.id.includes('llama3.1'))
        .map((m) => m.id);
      setSelectedIds(new Set(rec));
    } else if (type === 'code') {
      const code = data.models.filter((m) => m.isCode || m.id === 'auto').map((m) => m.id);
      setSelectedIds(new Set(code));
    }
  };

  const copyToClipboard = (text: string, keyName: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(keyName);
    setTimeout(() => setCopiedKey(null), 2500);
  };

  const downloadFile = (content: string, filename: string) => {
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleApplyToClient = async (client: 'opencode' | 'continue') => {
    setApplyState((prev) => ({
      ...prev,
      [client]: { loading: true, message: 'Applying configuration...' },
    }));

    try {
      const res = await fetch('/api/v1/configurator/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client,
          protocol,
          models: selectedModelsList,
        }),
      });

      const json = await res.json();
      if (json.success) {
        setApplyState((prev) => ({
          ...prev,
          [client]: { loading: false, message: `✓ ${json.message}`, error: false },
        }));
        await fetchData();
      } else {
        setApplyState((prev) => ({
          ...prev,
          [client]: { loading: false, message: `Failed: ${json.error}`, error: true },
        }));
      }
    } catch (err: any) {
      setApplyState((prev) => ({
        ...prev,
        [client]: { loading: false, message: `Error: ${err.message}`, error: true },
      }));
    } finally {
      setTimeout(() => {
        setApplyState((prev) => ({
          ...prev,
          [client]: { loading: false, message: null },
        }));
      }, 5000);
    }
  };

  // Generate Snippets
  const openCodeSnippet = useMemo(() => {
    const modelsMap: Record<string, { limit: { context: number; output: number }; name: string }> = {};
    selectedModelsList.forEach((m) => {
      modelsMap[m.id] = {
        name: m.name,
        limit: {
          context: m.contextLimit,
          output: m.outputLimit,
        },
      };
    });

    return JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: 'Eluvix/auto',
        small_model: 'Eluvix/auto',
        provider: {
          Eluvix: {
            name: 'Eluvix Router (local)',
            npm: '@ai-sdk/openai-compatible',
            options: {
              apiKey,
              baseURL: currentBaseUrl,
            },
            models: modelsMap,
          },
        },
      },
      null,
      2
    );
  }, [selectedModelsList, apiKey, currentBaseUrl]);

  const continueSnippet = useMemo(() => {
    const models = selectedModelsList.map((m) => ({
      title: `Eluvix - ${m.name.replace(' (via Eluvix Router)', '').replace(' (via Eluvix)', '')}`,
      provider: 'openai',
      model: m.id,
      apiBase: currentBaseUrl,
      apiKey: apiKey,
      contextLength: m.contextLimit,
    }));

    return JSON.stringify({ models }, null, 2);
  }, [selectedModelsList, apiKey, currentBaseUrl]);

  const caiSnippet = useMemo(() => {
    const primaryModel = selectedModelsList.find((m) => m.id === 'auto') ? 'auto' : selectedModelsList[0]?.id || 'auto';
    return `# Run cai (CrewsAIdarr) directly:
cai --openai-api-base "${currentBaseUrl}" \\
      --openai-api-key "${apiKey}" \\
      --model "openai/${primaryModel}"

# Or add to .crewsaidarr.conf.yml:
openai-api-base: "${currentBaseUrl}"
openai-api-key: "${apiKey}"
model: "openai/${primaryModel}"
`;
  }, [selectedModelsList, apiKey, currentBaseUrl]);

  const clineSnippet = useMemo(() => {
    const primaryModel = selectedModelsList.find((m) => m.id === 'auto') ? 'auto' : selectedModelsList[0]?.id || 'auto';
    return JSON.stringify(
      {
        apiProvider: 'openai-compatible',
        openAiBaseUrl: currentBaseUrl,
        openAiApiKey: apiKey,
        openAiModelId: primaryModel,
      },
      null,
      2
    );
  }, [selectedModelsList, apiKey, currentBaseUrl]);

  const pythonSnippet = useMemo(() => {
    return `from openai import OpenAI

# Initialize OpenAI client with Eluvix Gateway
client = OpenAI(
    base_url="${currentBaseUrl}",
    api_key="${apiKey}",
)

# Route via universal 'auto' or pass-through model ID
response = client.chat.completions.create(
    model="auto",
    messages=[
        {"role": "system", "content": "You are a helpful coding assistant."},
        {"role": "user", "content": "Write a quicksort in Python."}
    ],
    temperature=0.7,
)

print(response.choices[0].message.content)
`;
  }, [apiKey, currentBaseUrl]);

  const envSnippet = useMemo(() => {
    const lines = [
      `# Eluvix Local AI Gateway Environment`,
      `export OPENAI_BASE_URL="${currentBaseUrl}"`,
      `export OPENAI_API_KEY="${apiKey}"`,
      `export OPENAI_API_MODEL="auto"`,
    ];
    if (protocol === 'https' && data?.server.rootCaPath) {
      lines.push(
        `\n# For Node.js tools (OpenCode, Copilot, etc.) trusting local mkcert CA:`,
        `export NODE_EXTRA_CA_CERTS="${data.server.rootCaPath}"`
      );
    }
    return lines.join('\n');
  }, [currentBaseUrl, apiKey, protocol, data]);

  if (loading) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-slate-950 text-slate-100 font-sans p-6">
        <div className="flex items-center gap-3 text-sky-400">
          <span className="animate-spin text-2xl">⏳</span>
          <span className="text-lg font-medium">Loading Eluvix Configurator...</span>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen flex-col items-center p-6 md:p-12 bg-slate-950 text-slate-100 font-sans">
      <div className="max-w-6xl w-full">
        {/* Top Breadcrumb & Navigation */}
        <header className="flex flex-col md:flex-row justify-between items-start md:items-center pb-6 border-b border-slate-800 gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1">
              <Link href="/" className="hover:text-sky-400 transition">
                Eluvix
              </Link>
              <span>/</span>
              <span className="text-sky-400">Configurator</span>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-3xl">⚙️</span>
              <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-white">
                Client Configurator &amp; Auto-Generator
              </h1>
            </div>
            <p className="text-slate-400 text-sm mt-1">
              Auto-generate client configurations for OpenCode, Continue, Cursor, CrewsAIdarr (cai), and OpenAI SDKs based on active models.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Link
              href="/docs"
              className="bg-slate-800 hover:bg-slate-700 text-sky-300 font-semibold text-xs px-3.5 py-2 rounded-lg border border-slate-700 transition flex items-center gap-1.5"
            >
              <span>📖</span> Docs
            </Link>
            <Link
              href="/observability"
              className="bg-purple-600 hover:bg-purple-500 text-white font-semibold text-xs px-3.5 py-2 rounded-lg shadow-lg shadow-purple-600/20 transition flex items-center gap-1.5"
            >
              <span>📊</span> Observability
            </Link>
            <Link
              href="/"
              className="bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs px-3 py-2 rounded-lg border border-slate-700 transition"
            >
              Dashboard
            </Link>
            <Link
              href="/editor"
              className="bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-xs px-3.5 py-2 rounded-lg shadow-lg shadow-indigo-600/20 transition flex items-center gap-1.5"
            >
              <span>🔀</span> Node Editor
            </Link>
            <Link
              href="/playground"
              className="bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs px-3.5 py-2 rounded-lg shadow-lg shadow-emerald-600/20 transition flex items-center gap-1.5"
            >
              <span>🧪</span> Trace Playground
            </Link>
          </div>
        </header>

        {/* Gateway Connection & Protocol Status */}
        <section className="mt-8 bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-xl">
          <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4 pb-6 border-b border-slate-800">
            <div>
              <span className="text-xs font-bold text-sky-400 uppercase tracking-wider">Gateway Connection</span>
              <h2 className="text-lg font-bold text-white mt-0.5">Active Endpoints &amp; Authentication</h2>
            </div>

            {/* Protocol Switcher */}
            <div className="flex items-center gap-2 bg-slate-950 p-1.5 rounded-lg border border-slate-800">
              <span className="text-xs text-slate-400 px-2 font-medium">Protocol:</span>
              <button
                onClick={() => setProtocol('https')}
                className={`text-xs px-3 py-1.5 rounded-md font-medium transition flex items-center gap-1.5 ${
                  protocol === 'https'
                    ? 'bg-sky-500 text-slate-950 font-bold shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>🔒</span> HTTPS (:3588)
              </button>
              <button
                onClick={() => setProtocol('http')}
                className={`text-xs px-3 py-1.5 rounded-md font-medium transition flex items-center gap-1.5 ${
                  protocol === 'http'
                    ? 'bg-emerald-500 text-slate-950 font-bold shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>⚡</span> HTTP (:3580 Loopback)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-6">
            {/* Base URL */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3.5 flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">OpenAI Base URL</span>
                <div className="font-mono text-xs text-sky-300 mt-1 break-all select-all font-semibold">
                  {currentBaseUrl}
                </div>
              </div>
              <button
                onClick={() => copyToClipboard(currentBaseUrl, 'baseUrl')}
                className="mt-3 text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 px-2.5 rounded-sm transition self-start"
              >
                {copiedKey === 'baseUrl' ? '✓ Copied!' : '📋 Copy URL'}
              </button>
            </div>

            {/* API Key */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3.5 flex flex-col justify-between">
              <div>
                <div className="flex justify-between items-center">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">API Key (Admin)</span>
                  <button
                    onClick={() => setShowApiKey(!showApiKey)}
                    className="text-[11px] text-sky-400 hover:underline"
                  >
                    {showApiKey ? 'Hide' : 'Reveal'}
                  </button>
                </div>
                <div className="font-mono text-xs text-emerald-400 mt-1 break-all select-all font-semibold">
                  {showApiKey ? apiKey : '••••••••••••••••'}
                </div>
              </div>
              <button
                onClick={() => copyToClipboard(apiKey, 'apiKey')}
                className="mt-3 text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 py-1 px-2.5 rounded-sm transition self-start"
              >
                {copiedKey === 'apiKey' ? '✓ Copied!' : '📋 Copy Key'}
              </button>
            </div>

            {/* Model Detection & Sync */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3.5 flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Detected Models</span>
                <div className="flex items-center gap-2 mt-1">
                  <span className="text-xl font-extrabold text-white">{data?.models.length || 0}</span>
                  <span className="text-xs text-slate-400">models across {data?.upstreamsCount || 0} upstreams</span>
                </div>
              </div>
              <button
                onClick={handleRefreshUpstreams}
                disabled={refreshing}
                className="mt-3 text-xs bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-medium py-1 px-3 rounded-sm transition self-start flex items-center gap-1.5"
              >
                <span className={refreshing ? 'animate-spin' : ''}>🔄</span>
                {refreshing ? 'Scanning Upstreams...' : 'Scan Upstreams'}
              </button>
            </div>
          </div>

          {refreshMessage && (
            <div className="mt-4 p-3 rounded-lg text-xs bg-slate-950 border border-indigo-500/40 text-indigo-300 font-mono flex items-center gap-2">
              <span>ℹ️</span> {refreshMessage}
            </div>
          )}
        </section>

        {/* Model Selection & Customization */}
        <section className="mt-8 bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-xl">
          <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 pb-4 border-b border-slate-800">
            <div>
              <span className="text-xs font-bold text-sky-400 uppercase tracking-wider">Model Selection</span>
              <h2 className="text-lg font-bold text-white mt-0.5">
                Active Models ({selectedIds.size} of {data?.models.length || 0} selected)
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-400">Presets:</span>
              <button
                onClick={() => selectPreset('all')}
                className="text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 px-2.5 py-1 rounded-sm transition"
              >
                All
              </button>
              <button
                onClick={() => selectPreset('recommended')}
                className="text-xs bg-indigo-950 hover:bg-indigo-900 text-indigo-300 border border-indigo-700/50 px-2.5 py-1 rounded-sm transition font-medium"
              >
                Recommended
              </button>
              <button
                onClick={() => selectPreset('code')}
                className="text-xs bg-emerald-950 hover:bg-emerald-900 text-emerald-300 border border-emerald-700/50 px-2.5 py-1 rounded-sm transition font-medium"
              >
                Coding
              </button>
              <button
                onClick={() => selectPreset('none')}
                className="text-xs bg-slate-800 hover:bg-slate-700 text-slate-400 px-2.5 py-1 rounded-sm transition"
              >
                Deselect
              </button>
            </div>
          </div>

          <div className="mt-4 mb-4">
            <input
              type="text"
              placeholder="Search detected models..."
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 placeholder-slate-500 focus:outline-hidden focus:border-sky-500 font-sans"
            />
          </div>

          {/* Model Matrix Table */}
          <div className="max-h-64 overflow-y-auto border border-slate-800 rounded-lg bg-slate-950">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-900 text-slate-400 font-semibold border-b border-slate-800">
                <tr>
                  <th className="p-2.5 w-10">Select</th>
                  <th className="p-2.5">Model ID</th>
                  <th className="p-2.5">Provider / Upstream</th>
                  <th className="p-2.5 w-32">Context Window</th>
                  <th className="p-2.5 w-28">Max Output</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-850">
                {filteredModels.map((m) => {
                  const isChecked = selectedIds.has(m.id);
                  const lim = customLimits[m.id] || { context: m.contextLimit, output: m.outputLimit };

                  return (
                    <tr
                      key={m.id}
                      className={`hover:bg-slate-900/60 transition ${isChecked ? 'bg-slate-900/30' : 'opacity-60'}`}
                    >
                      <td className="p-2.5 text-center">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleModel(m.id)}
                          className="rounded-sm border-slate-700 text-sky-500 focus:ring-sky-500 h-4 w-4 bg-slate-900 cursor-pointer"
                        />
                      </td>
                      <td className="p-2.5 font-mono text-slate-200 font-medium">
                        <div className="flex items-center gap-2">
                          <span>{m.id}</span>
                          {m.id === 'auto' && (
                            <span className="bg-sky-950 text-sky-400 border border-sky-800 text-[10px] px-1.5 py-0.5 rounded-sm font-bold">
                              Dynamic Router
                            </span>
                          )}
                          {m.isFrontier && m.id !== 'auto' && (
                            <span className="bg-purple-950 text-purple-400 border border-purple-800 text-[10px] px-1.5 py-0.5 rounded-sm">
                              Frontier
                            </span>
                          )}
                          {m.isCode && m.id !== 'auto' && (
                            <span className="bg-emerald-950 text-emerald-400 border border-emerald-800 text-[10px] px-1.5 py-0.5 rounded-sm">
                              Coding
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="p-2.5 text-slate-400">{m.provider}</td>
                      <td className="p-2.5">
                        <input
                          type="number"
                          value={lim.context}
                          onChange={(e) => {
                            const val = parseInt(e.target.value, 10) || 0;
                            setCustomLimits((prev) => ({
                              ...prev,
                              [m.id]: { ...lim, context: val },
                            }));
                          }}
                          className="w-24 bg-slate-900 border border-slate-800 rounded-sm px-2 py-1 text-slate-200 font-mono text-xs focus:outline-hidden focus:border-sky-500"
                        />
                      </td>
                      <td className="p-2.5">
                        <input
                          type="number"
                          value={lim.output}
                          onChange={(e) => {
                            const val = parseInt(e.target.value, 10) || 0;
                            setCustomLimits((prev) => ({
                              ...prev,
                              [m.id]: { ...lim, output: val },
                            }));
                          }}
                          className="w-20 bg-slate-900 border border-slate-800 rounded-sm px-2 py-1 text-slate-200 font-mono text-xs focus:outline-hidden focus:border-sky-500"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* Client Configuration Tabs */}
        <section className="mt-8 bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-xl">
          <div className="pb-4 border-b border-slate-800">
            <span className="text-xs font-bold text-sky-400 uppercase tracking-wider">Client Integrations</span>
            <h2 className="text-lg font-bold text-white mt-0.5">Generate or Apply Configuration Snippets</h2>
          </div>

          {/* Navigation Tabs */}
          <div className="flex flex-wrap gap-2 mt-4 pb-2 border-b border-slate-800">
            {[
              { id: 'opencode', label: 'OpenCode', badge: data?.clients.opencode.installed ? 'Installed' : null },
              { id: 'continue', label: 'Continue.dev', badge: data?.clients.continue.installed ? 'Installed' : null },
              { id: 'cursor', label: 'Cursor & Windsurf' },
              { id: 'cai', label: 'CrewsAIdarr (cai)' },
              { id: 'cline', label: 'Cline / Claude Dev' },
              { id: 'python', label: 'Python / OpenAI SDK' },
              { id: 'env', label: 'Shell / .env' },
              { id: 'keys', label: '🔑 Scoped API Keys' },
            ].map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id as any)}
                className={`text-xs px-3.5 py-2 rounded-lg font-medium transition flex items-center gap-1.5 ${
                  activeTab === tab.id
                    ? 'bg-sky-500 text-slate-950 font-bold shadow-md shadow-sky-500/20'
                    : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
                }`}
              >
                <span>{tab.label}</span>
                {tab.badge && (
                  <span className="bg-emerald-950 text-emerald-400 border border-emerald-800 text-[10px] px-1 rounded-sm font-bold">
                    ✓ {tab.badge}
                  </span>
                )}
              </button>
            ))}
          </div>

          {/* Tab Content */}
          <div className="mt-6">
            {/* OpenCode */}
            {activeTab === 'opencode' && (
              <div>
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-4">
                  <div>
                    <h3 className="text-sm font-bold text-white flex items-center gap-2">
                      OpenCode Configuration
                      <span className="font-mono text-xs text-slate-400 font-normal">
                        ({data?.clients.opencode.configPath})
                      </span>
                    </h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Adds Eluvix as an OpenAI-compatible provider with {selectedModelsList.length} configured models.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => handleApplyToClient('opencode')}
                      disabled={applyState.opencode?.loading}
                      className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs px-3.5 py-1.5 rounded-lg shadow-sm transition flex items-center gap-1.5"
                    >
                      <span>🚀</span>
                      {applyState.opencode?.loading ? 'Applying...' : 'Apply to Local Config'}
                    </button>
                    <button
                      onClick={() => copyToClipboard(openCodeSnippet, 'opencode')}
                      className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                    >
                      {copiedKey === 'opencode' ? '✓ Copied!' : '📋 Copy JSON'}
                    </button>
                    <button
                      onClick={() => downloadFile(openCodeSnippet, 'opencode.json')}
                      className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                    >
                      💾 Download
                    </button>
                  </div>
                </div>

                {applyState.opencode?.message && (
                  <div
                    className={`mb-4 p-3 rounded-lg text-xs font-mono ${
                      applyState.opencode.error
                        ? 'bg-rose-950/80 border border-rose-800 text-rose-300'
                        : 'bg-emerald-950/80 border border-emerald-800 text-emerald-300'
                    }`}
                  >
                    {applyState.opencode.message}
                  </div>
                )}

                <div className="relative">
                  <pre className="bg-slate-950 border border-slate-800 rounded-lg p-4 font-mono text-xs text-slate-300 overflow-x-auto max-h-96">
                    {openCodeSnippet}
                  </pre>
                </div>
              </div>
            )}

            {/* Continue.dev */}
            {activeTab === 'continue' && (
              <div>
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-4">
                  <div>
                    <h3 className="text-sm font-bold text-white flex items-center gap-2">
                      Continue.dev Configuration
                      <span className="font-mono text-xs text-slate-400 font-normal">
                        ({data?.clients.continue.configPath})
                      </span>
                    </h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Adds Eluvix models into the Continue.dev <code className="text-sky-400">models</code> array in <code className="text-sky-400">~/.continue/config.json</code>.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => handleApplyToClient('continue')}
                      disabled={applyState.continue?.loading}
                      className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs px-3.5 py-1.5 rounded-lg shadow-sm transition flex items-center gap-1.5"
                    >
                      <span>🚀</span>
                      {applyState.continue?.loading ? 'Applying...' : 'Apply to Local Config'}
                    </button>
                    <button
                      onClick={() => copyToClipboard(continueSnippet, 'continue')}
                      className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                    >
                      {copiedKey === 'continue' ? '✓ Copied!' : '📋 Copy JSON'}
                    </button>
                    <button
                      onClick={() => downloadFile(continueSnippet, 'continue-models.json')}
                      className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                    >
                      💾 Download
                    </button>
                  </div>
                </div>

                {applyState.continue?.message && (
                  <div
                    className={`mb-4 p-3 rounded-lg text-xs font-mono ${
                      applyState.continue.error
                        ? 'bg-rose-950/80 border border-rose-800 text-rose-300'
                        : 'bg-emerald-950/80 border border-emerald-800 text-emerald-300'
                    }`}
                  >
                    {applyState.continue.message}
                  </div>
                )}

                <div className="relative">
                  <pre className="bg-slate-950 border border-slate-800 rounded-lg p-4 font-mono text-xs text-slate-300 overflow-x-auto max-h-96">
                    {continueSnippet}
                  </pre>
                </div>
              </div>
            )}

            {/* Cursor & Windsurf */}
            {activeTab === 'cursor' && (
              <div>
                <div className="mb-4">
                  <h3 className="text-sm font-bold text-white">Cursor &amp; Windsurf Settings</h3>
                  <p className="text-xs text-slate-400 mt-1">
                    In Cursor Settings ➔ <strong>Models</strong> ➔ <strong>OpenAI API Key</strong>, toggle &ldquo;Override OpenAI Base URL&rdquo; and enter the values below:
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="bg-slate-950 border border-slate-800 rounded-lg p-4">
                    <span className="text-xs text-slate-400 font-semibold uppercase">Base URL</span>
                    <div className="font-mono text-xs text-sky-400 mt-1 select-all">{currentBaseUrl}</div>
                    <button
                      onClick={() => copyToClipboard(currentBaseUrl, 'cursorBase')}
                      className="mt-3 text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 px-3 py-1 rounded-sm transition"
                    >
                      {copiedKey === 'cursorBase' ? '✓ Copied!' : '📋 Copy Base URL'}
                    </button>
                  </div>

                  <div className="bg-slate-950 border border-slate-800 rounded-lg p-4">
                    <span className="text-xs text-slate-400 font-semibold uppercase">API Key</span>
                    <div className="font-mono text-xs text-emerald-400 mt-1 select-all">{apiKey}</div>
                    <button
                      onClick={() => copyToClipboard(apiKey, 'cursorKey')}
                      className="mt-3 text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 px-3 py-1 rounded-sm transition"
                    >
                      {copiedKey === 'cursorKey' ? '✓ Copied!' : '📋 Copy API Key'}
                    </button>
                  </div>
                </div>

                <div className="mt-4 bg-slate-950 border border-slate-800 rounded-lg p-4">
                  <span className="text-xs text-slate-400 font-semibold uppercase">Recommended Model Names</span>
                  <div className="flex flex-wrap gap-2 mt-2">
                    {selectedModelsList.map((m) => (
                      <button
                        key={m.id}
                        onClick={() => copyToClipboard(m.id, `cursorModel-${m.id}`)}
                        className="bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 text-xs px-2.5 py-1 rounded-sm font-mono transition"
                      >
                        {copiedKey === `cursorModel-${m.id}` ? '✓ Copied' : m.id}
                      </button>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-500 mt-2">
                    Tip: Add <code className="text-sky-400 font-mono">auto</code> in Cursor to utilize Eluvix&apos;s intelligent multi-tier routing.
                  </p>
                </div>
              </div>
            )}

            {/* CrewsAIdarr (cai) */}
            {activeTab === 'cai' && (
              <div>
                <div className="flex justify-between items-center mb-4">
                  <div>
                    <h3 className="text-sm font-bold text-white">CrewsAIdarr (cai) Configuration</h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Run cai in your terminal or persist parameters to <code className="text-sky-400">.crewsaidarr.conf.yml</code>.
                    </p>
                  </div>
                  <button
                    onClick={() => copyToClipboard(caiSnippet, 'cai')}
                    className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                  >
                    {copiedKey === 'cai' ? '✓ Copied!' : '📋 Copy Snippet'}
                  </button>
                </div>

                <pre className="bg-slate-950 border border-slate-800 rounded-lg p-4 font-mono text-xs text-slate-300 overflow-x-auto">
                  {caiSnippet}
                </pre>
                <p className="text-xs text-slate-400 mt-3">
                  Eluvix can also drive cai for you: add a harness upstream with kind{' '}
                  <code className="text-sky-400">cai</code> (model{' '}
                  <code className="text-sky-400">harness/cai</code>), a target repo
                  (<code className="text-sky-400">harness.cai.repoPath</code>), and a
                  chat-scoped, spend-capped <code className="text-sky-400">elx_</code> key
                  as the upstream API key. Driven runs edit the working tree and return the
                  real git diff for review — nothing is committed automatically, and shell
                  commands are denied unless explicitly allowed.
                </p>
              </div>
            )}

            {/* Cline */}
            {activeTab === 'cline' && (
              <div>
                <div className="flex justify-between items-center mb-4">
                  <div>
                    <h3 className="text-sm font-bold text-white">Cline / Claude Dev / Roo Code</h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Configure Cline via the &ldquo;OpenAI Compatible&rdquo; API provider.
                    </p>
                  </div>
                  <button
                    onClick={() => copyToClipboard(clineSnippet, 'cline')}
                    className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                  >
                    {copiedKey === 'cline' ? '✓ Copied!' : '📋 Copy JSON'}
                  </button>
                </div>

                <pre className="bg-slate-950 border border-slate-800 rounded-lg p-4 font-mono text-xs text-slate-300 overflow-x-auto">
                  {clineSnippet}
                </pre>
              </div>
            )}

            {/* Python / OpenAI SDK */}
            {activeTab === 'python' && (
              <div>
                <div className="flex justify-between items-center mb-4">
                  <div>
                    <h3 className="text-sm font-bold text-white">Python / OpenAI SDK &amp; LiteLLM</h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Connect using standard official <code className="text-sky-400">openai</code> library.
                    </p>
                  </div>
                  <button
                    onClick={() => copyToClipboard(pythonSnippet, 'python')}
                    className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                  >
                    {copiedKey === 'python' ? '✓ Copied!' : '📋 Copy Code'}
                  </button>
                </div>

                <pre className="bg-slate-950 border border-slate-800 rounded-lg p-4 font-mono text-xs text-slate-300 overflow-x-auto">
                  {pythonSnippet}
                </pre>
              </div>
            )}

            {/* Shell / .env */}
            {activeTab === 'env' && (
              <div>
                <div className="flex justify-between items-center mb-4">
                  <div>
                    <h3 className="text-sm font-bold text-white">Shell Environment &amp; .env File</h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Export variables in your bash/zsh session or copy into your project&apos;s <code className="text-sky-400">.env</code>.
                    </p>
                  </div>
                  <button
                    onClick={() => copyToClipboard(envSnippet, 'env')}
                    className="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                  >
                    {copiedKey === 'env' ? '✓ Copied!' : '📋 Copy Environment'}
                  </button>
                </div>

                <pre className="bg-slate-950 border border-slate-800 rounded-lg p-4 font-mono text-xs text-slate-300 overflow-x-auto">
                  {envSnippet}
                </pre>
              </div>
            )}

            {/* Scoped API Keys & Paperclip Policy Manager */}
            {activeTab === 'keys' && (
              <div className="space-y-6">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-white">Scoped API Keys &amp; Paperclip Governance</h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Mint least-privilege <code className="text-sky-400">elx_</code> keys scoped by Paperclip company, Switchyard max tier, cost/1k ceiling, and HMAC SecretRef.
                    </p>
                  </div>
                  <button
                    onClick={fetchKeys}
                    disabled={keysLoading}
                    className="bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
                  >
                    {keysLoading ? 'Refreshing...' : '↻ Refresh Keys'}
                  </button>
                </div>

                {newlyMintedKey && (
                  <div className="bg-emerald-950/70 border border-emerald-700 rounded-lg p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-emerald-300">
                        New API Key Minted ({newlyMintedKey.label}) — Copy Now (shown once)
                      </span>
                      <div className="flex gap-2">
                        <button
                          onClick={() => copyToClipboard(newlyMintedKey.key, 'mintedKey')}
                          className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold px-2.5 py-1 rounded-sm"
                        >
                          {copiedKey === 'mintedKey' ? '✓ Copied!' : '📋 Copy Key'}
                        </button>
                        <button
                          onClick={() => setNewlyMintedKey(null)}
                          className="text-xs text-slate-400 hover:text-white px-2 py-1"
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                    <div className="font-mono text-xs text-emerald-200 bg-slate-950 border border-emerald-900 rounded-sm px-3 py-2 select-all break-all">
                      {newlyMintedKey.key}
                    </div>
                  </div>
                )}

                {keysError && (
                  <div className="bg-rose-950/70 border border-rose-800 text-rose-200 rounded-lg px-4 py-2.5 text-xs">
                    {keysError}
                  </div>
                )}

                {/* Existing Keys Table */}
                <div className="overflow-x-auto border border-slate-800 rounded-lg bg-slate-950">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-900 text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="p-2.5">Label</th>
                        <th className="p-2.5">Prefix</th>
                        <th className="p-2.5">Scopes</th>
                        <th className="p-2.5">Paperclip Companies</th>
                        <th className="p-2.5">Ceilings</th>
                        <th className="p-2.5">Limits</th>
                        <th className="p-2.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {scopedKeys.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-4 text-center text-slate-500">
                            {keysLoading ? 'Loading keys...' : 'No scoped API keys minted yet.'}
                          </td>
                        </tr>
                      ) : (
                        scopedKeys.map((k) => (
                          <tr key={k.id} className="hover:bg-slate-900/50">
                            <td className="p-2.5 font-medium text-slate-200">{k.label}</td>
                            <td className="p-2.5 font-mono text-sky-400">{k.key}</td>
                            <td className="p-2.5">
                              <div className="flex flex-wrap gap-1">
                                {(k.scopes || ['chat']).map((s) => (
                                  <span
                                    key={s}
                                    className="px-1.5 py-0.5 rounded-sm bg-slate-800 text-slate-300 font-mono text-[10px]"
                                  >
                                    {s}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td className="p-2.5 font-mono text-[11px] text-amber-300">
                              {k.paperclip?.companyIds?.length
                                ? k.paperclip.companyIds.join(', ')
                                : 'All companies'}
                            </td>
                            <td className="p-2.5 text-[11px] text-slate-300">
                              {[
                                k.paperclip?.maxTier ? `tier≤${k.paperclip.maxTier}` : null,
                                typeof k.paperclip?.maxCostPer1kUsd === 'number'
                                  ? `$${k.paperclip.maxCostPer1kUsd}/1k`
                                  : null,
                                k.paperclip?.hmacSecret ? `HMAC:${k.paperclip.hmacSecret}` : null,
                              ]
                                .filter(Boolean)
                                .join(' · ') || 'Default'}
                            </td>
                            <td className="p-2.5 text-[11px] text-slate-400">
                              {[
                                typeof k.rpm === 'number' ? `${k.rpm} RPM` : null,
                                typeof k.maxDailySpendUsd === 'number'
                                  ? `$${k.maxDailySpendUsd}/day`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ') || 'Unbounded'}
                            </td>
                            <td className="p-2.5 text-right">
                              <button
                                onClick={() => handleRevokeKey(k.id)}
                                className="text-rose-400 hover:text-rose-300 border border-rose-900/60 bg-rose-950/40 px-2 py-1 rounded-sm text-[11px]"
                              >
                                Revoke
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Mint New Scoped Key Form */}
                <form
                  onSubmit={handleMintKey}
                  className="bg-slate-950 border border-slate-800 rounded-lg p-4 space-y-4"
                >
                  <div className="text-xs font-bold text-sky-400 uppercase tracking-wider">
                    Mint New Scoped Key
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Key Label</label>
                      <input
                        type="text"
                        value={keyLabel}
                        onChange={(e) => setKeyLabel(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white"
                        placeholder="Paperclip ACME Harness"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        Company IDs Allowlist (CSV, empty = any)
                      </label>
                      <input
                        type="text"
                        value={keyCompanyIds}
                        onChange={(e) => setKeyCompanyIds(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white font-mono"
                        placeholder="cmp-acme, cmp-labs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        Max Virtual Tier Ceiling
                      </label>
                      <select
                        value={keyMaxTier}
                        onChange={(e) => setKeyMaxTier(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white"
                      >
                        <option value="">No Tier Ceiling</option>
                        <option value="fast-local">fast-local (Tier 1)</option>
                        <option value="code-specialist">code-specialist (Tier 2)</option>
                        <option value="heavy-reasoning">heavy-reasoning (Tier 3)</option>
                        <option value="frontier-verified">frontier-verified (Tier 4)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        Max Cost / 1k Tokens (USD)
                      </label>
                      <input
                        type="number"
                        step="0.001"
                        min="0"
                        value={keyMaxCostPer1k}
                        onChange={(e) => setKeyMaxCostPer1k(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white font-mono"
                        placeholder="0.015"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">RPM / Daily Budget ($)</label>
                      <div className="flex gap-2">
                        <input
                          type="number"
                          min="1"
                          value={keyRpm}
                          onChange={(e) => setKeyRpm(e.target.value)}
                          className="w-1/2 bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white font-mono"
                          placeholder="RPM"
                        />
                        <input
                          type="number"
                          step="0.5"
                          min="0"
                          value={keyDailySpend}
                          onChange={(e) => setKeyDailySpend(e.target.value)}
                          className="w-1/2 bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white font-mono"
                          placeholder="$/day"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">
                        HMAC Secret or SecretRef
                      </label>
                      <input
                        type="text"
                        value={keyHmacSecret}
                        onChange={(e) => setKeyHmacSecret(e.target.value)}
                        className="w-full bg-slate-900 border border-slate-700 rounded-sm px-2.5 py-1.5 text-xs text-white font-mono"
                        placeholder="env:PAPERCLIP_ELUVIX_HMAC_SECRET"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                      <div className="text-[11px] text-slate-400">Granted Scopes</div>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setKeyLabel('WatchTalk Secretary');
                            setKeyScopes(['chat', 'audio', 'report', 'delegate', 'calendar', 'reminders', 'domain-write', 'persona:secretary']);
                          }}
                          className="text-[10px] px-2 py-0.5 rounded-sm bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 hover:bg-indigo-500/30 font-mono"
                        >
                          WatchTalk Secretary Preset
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setKeyLabel('Coder Agent');
                            setKeyScopes(['chat', 'mcp', 'persona:coder', 'domain:code']);
                          }}
                          className="text-[10px] px-2 py-0.5 rounded-sm bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/30 font-mono"
                        >
                          Coder Preset
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setKeyLabel('Designer Agent');
                            setKeyScopes(['chat', 'images', 'mockup', 'persona:designer', 'domain:design']);
                          }}
                          className="text-[10px] px-2 py-0.5 rounded-sm bg-pink-500/20 border border-pink-400/40 text-pink-200 hover:bg-pink-500/30 font-mono"
                        >
                          Designer Preset
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {[
                        'chat', 'paperclip', 'embeddings', 'audio', 'images', 'mcp', 'evals:live', 'export',
                        'batches', 'rerank', 'prompts', 'webhooks', 'admin:config',
                        'report', 'delegate', 'calendar', 'reminders', 'mockup', 'domain-write',
                        'persona:secretary', 'persona:coder', 'persona:designer',
                        'domain:code', 'domain:design', 'domain:projects', 'domain:health', 'domain:finance', 'domain:farm', 'domain:grants',
                      ].map(
                        (s) => (
                          <label
                            key={s}
                            className="flex items-center gap-1.5 bg-slate-900 border border-slate-800 px-2 py-1 rounded-sm text-[11px] text-slate-300 cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={keyScopes.includes(s)}
                              onChange={() => toggleKeyScope(s)}
                            />
                            <span className="font-mono">{s}</span>
                          </label>
                        )
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-800">
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={keyAllowUnsigned}
                        onChange={(e) => setKeyAllowUnsigned(e.target.checked)}
                      />
                      Allow unsigned `x-paperclip-*` headers for this key
                    </label>
                    <button
                      type="submit"
                      disabled={mintingKey}
                      className="bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-slate-950 font-bold text-xs px-4 py-2 rounded-lg transition"
                    >
                      {mintingKey ? 'Minting...' : '+ Mint Scoped API Key'}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
