"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import NodeHealthIndicator from '../NodeHealthIndicator';
import { Handle, Position, useReactFlow } from '@xyflow/react';
import type {
  VllmRecipeCatalogEntry,
  VllmRecipeConfig,
  VllmRecipeHardwareProfile,
  VllmRecipeMetadata,
  VllmRecipeStrategySpec,
} from '@eluvixos/router-core/vllm-recipes';
import {
  VLLM_OFFLOAD_PRESETS,
  buildVllmOffloadServeArgs,
  generateLmCacheConfigYaml,
  isLmCacheActive,
  type VllmKvOffloadConnector,
  type VllmKvOffloadSpecName,
  type VllmKvRole,
  type VllmOffloadConfig,
  type VllmOffloadPresetId,
  type VllmSecondaryTier,
  type VllmWeightOffloadMode,
} from '@eluvixos/router-core/vllm-offload';

function mergeOffloadUiState(raw?: VllmOffloadConfig | null): VllmOffloadConfig {
  return {
    enabled: Boolean(raw?.enabled),
    gpuMemoryUtilization: typeof raw?.gpuMemoryUtilization === 'number' ? raw.gpuMemoryUtilization : 0.9,
    kvOffload: {
      enabled: raw?.kvOffload?.enabled ?? true,
      connector: raw?.kvOffload?.connector || 'OffloadingConnector',
      kvRole: raw?.kvOffload?.kvRole || 'kv_both',
      cpuBytesToUseGb: raw?.kvOffload?.cpuBytesToUseGb ?? 32,
      secondaryTiers:
        Array.isArray(raw?.kvOffload?.secondaryTiers) && raw.kvOffload.secondaryTiers.length > 0
          ? raw.kvOffload.secondaryTiers
          : ['STORAGE'],
      lmcache: {
        localDiskPath: raw?.kvOffload?.lmcache?.localDiskPath || '/mnt/nvme/lmcache',
        maxLocalDiskGb: raw?.kvOffload?.lmcache?.maxLocalDiskGb ?? 100,
        maxLocalCpuGb: raw?.kvOffload?.lmcache?.maxLocalCpuGb ?? 16,
        chunkSize: raw?.kvOffload?.lmcache?.chunkSize ?? 256,
        configFilePath: raw?.kvOffload?.lmcache?.configFilePath || './lmcache_config.yaml',
        saveDecodeCache: raw?.kvOffload?.lmcache?.saveDecodeCache !== false,
      },
    },
    weightOffload: {
      mode: raw?.weightOffload?.mode || 'none',
      cpuOffloadGb: raw?.weightOffload?.cpuOffloadGb ?? 32,
      groupSize: raw?.weightOffload?.groupSize ?? 4,
      numInGroup: raw?.weightOffload?.numInGroup ?? 2,
      prefetchStep: raw?.weightOffload?.prefetchStep ?? 1,
    },
    nvramMountPath: raw?.nvramMountPath || '/mnt/nvme/vllm-kv',
    applyToCompose: raw?.applyToCompose !== false,
  };
}

const QUICK_VLLM_RECIPES = [
  'Qwen/Qwen3-32B',
  'Qwen/Qwen3-8B',
  'deepseek-ai/DeepSeek-R1',
  'meta-llama/Llama-3.3-70B-Instruct',
  'Google/gemma-4-26B-A4B-it',
];

function mapRecipePrecisionToQuantFormat(precision?: string): string | null {
  const p = (precision || '').toLowerCase();
  if (!p) return null;
  if (p.includes('nvfp4')) return 'nvfp4';
  if (p.includes('mxfp4')) return 'mxfp4';
  if (p.includes('fp8')) return 'fp8_e4m3';
  if (p.includes('int4') || p.includes('awq') || p.includes('gptq')) return 'int4_awq';
  if (p.includes('bf16') || p.includes('fp16')) return 'bf16';
  return null;
}

interface DiscoveredModel {
  id: string;
  name?: string;
  size?: number | string;
  recipe?: string;
  ownedBy?: string;
  labels?: string[];
}

export default function VllmNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [endpoint, setEndpoint] = useState<string>(data?.endpoint || 'http://localhost:8000');
  const [priority, setPriority] = useState<number>(data?.priority ?? 22);
  const [visionCapable, setVisionCapable] = useState<boolean>(data?.visionCapable ?? false);
  const [selectedModel, setSelectedModel] = useState<string>(data?.selectedModel || '*');
  const [models, setModels] = useState<string[]>(data?.models || []);
  const [details, setDetails] = useState<DiscoveredModel[]>(data?.modelDetails || []);
  const [status, setStatus] = useState<'idle' | 'checking' | 'online' | 'offline'>('idle');
  const [expanded, setExpanded] = useState<boolean>(false);
  const [showDisagg, setShowDisagg] = useState<boolean>(Boolean(data?.disaggregation?.role && data.disaggregation.role !== 'colocated'));
  const [disaggregationRole, setDisaggregationRole] = useState<'colocated' | 'prefill' | 'decode' | 'pd-disaggregated'>(
    data?.disaggregation?.role === 'pd-pair' ? 'pd-disaggregated' : (data?.disaggregation?.role || 'colocated')
  );
  const [kvConnector, setKvConnector] = useState<'NixlConnector' | 'OffloadingConnector' | 'LMCacheConnectorV1' | 'none'>(
    data?.disaggregation?.kvConnector || (data?.disaggregation?.role && data.disaggregation.role !== 'colocated' ? 'NixlConnector' : 'none')
  );
  const [kvCacheDtype, setKvCacheDtype] = useState<'auto' | 'fp8_e4m3' | 'bf16' | 'nvfp4' | 'mxfp4'>(
    data?.disaggregation?.kvCacheDtype || 'fp8_e4m3'
  );
  const [tensorParallelSize, setTensorParallelSize] = useState<number>(
    data?.disaggregation?.tensorParallelSize ?? 4
  );
  const [rdmaDevice, setRdmaDevice] = useState<string>(
    data?.disaggregation?.rdmaDevice || 'mlx5_0:1'
  );
  const [decodeEndpoint, setDecodeEndpoint] = useState<string>(
    data?.disaggregation?.decodeEndpoint || 'http://localhost:8200'
  );
  const [confidentialEnabled, setConfidentialEnabled] = useState<boolean>(
    Boolean(data?.confidential?.enabled)
  );
  const [confidentialArch, setConfidentialArch] = useState<string>(
    data?.confidential?.architecture || 'sev-snp-h100-cc'
  );
  const [quantFormat, setQuantFormat] = useState<string>(
    data?.quantization?.format || 'fp8_e4m3'
  );
  const [outlierMitigation, setOutlierMitigation] = useState<string>(
    data?.quantization?.outlierMitigation || 'hadamard-quarot'
  );
  const [fabricTopology, setFabricTopology] = useState<string>(
    data?.fabric?.topology || 'rail-dlb-oooddp'
  );
  const [srv6UsidCarrier, setSrv6UsidCarrier] = useState<string>(
    data?.fabric?.srv6UsidCarrier || 'fcbb:bb00:0202:0104:0040::'
  );
  const [attentionBackend, setAttentionBackend] = useState<string>(
    data?.attentionKernel?.backend || 'fa3-fp8-hadamard'
  );
  const [vllmRecipe, setVllmRecipe] = useState<VllmRecipeConfig | null>(
    data?.vllmRecipe || null
  );
  const [showRecipes, setShowRecipes] = useState<boolean>(false);
  const [recipeCatalog, setRecipeCatalog] = useState<VllmRecipeCatalogEntry[]>([]);
  const [recipeCatalogTotal, setRecipeCatalogTotal] = useState<number>(0);
  const [recipeSearch, setRecipeSearch] = useState<string>('');
  const [hardwareProfiles, setHardwareProfiles] = useState<Record<string, VllmRecipeHardwareProfile>>({});
  const [strategiesMap, setStrategiesMap] = useState<Record<string, VllmRecipeStrategySpec>>({});
  const [recommendedHardware, setRecommendedHardware] = useState<{ hardware: string; reason?: string } | null>(null);
  const [selectedRecipeHfId, setSelectedRecipeHfId] = useState<string>(data?.vllmRecipe?.hfId || '');
  const [recipeMeta, setRecipeMeta] = useState<VllmRecipeMetadata | null>(null);
  const [recipeHardware, setRecipeHardware] = useState<string>(data?.vllmRecipe?.hardware || 'auto');
  const [recipeVariant, setRecipeVariant] = useState<string>(data?.vllmRecipe?.variant || 'default');
  const [recipeStrategy, setRecipeStrategy] = useState<string>(data?.vllmRecipe?.strategy || '');
  const [recipeHub, setRecipeHub] = useState<'huggingface' | 'modelscope'>(data?.vllmRecipe?.hub || 'huggingface');
  const [recipeFeatures, setRecipeFeatures] = useState<string[]>(data?.vllmRecipe?.features || []);
  const [applyRecipeToCompose, setApplyRecipeToCompose] = useState<boolean>(
    data?.vllmRecipe?.applyToCompose !== false
  );
  const [recipeLoading, setRecipeLoading] = useState<boolean>(false);
  const [recipeResolving, setRecipeResolving] = useState<boolean>(false);
  const [recipeError, setRecipeError] = useState<string | null>(null);
  const [recipeCopied, setRecipeCopied] = useState<boolean>(false);
  const [vllmOffload, setVllmOffload] = useState<VllmOffloadConfig>(() =>
    mergeOffloadUiState(data?.vllmOffload)
  );
  const [showOffload, setShowOffload] = useState<boolean>(Boolean(data?.vllmOffload?.enabled));
  const [offloadCopied, setOffloadCopied] = useState<boolean>(false);
  const catalogLoadedRef = useRef<boolean>(false);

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
      setEndpoint(data.endpoint || 'http://localhost:8000');
      setPriority(data.priority ?? 22);
      setVisionCapable(data.visionCapable ?? false);
      setSelectedModel(data.selectedModel || '*');
      if (Array.isArray(data.models)) setModels(data.models);
      if (Array.isArray(data.modelDetails)) setDetails(data.modelDetails);
      setDisaggregationRole(
        data.disaggregation?.role === 'pd-pair' ? 'pd-disaggregated' : (data.disaggregation?.role || 'colocated')
      );
      setKvConnector(
        data.disaggregation?.kvConnector || (data.disaggregation?.role && data.disaggregation.role !== 'colocated' ? 'NixlConnector' : 'none')
      );
      setKvCacheDtype(data.disaggregation?.kvCacheDtype || 'fp8_e4m3');
      setTensorParallelSize(data.disaggregation?.tensorParallelSize ?? 4);
      setRdmaDevice(data.disaggregation?.rdmaDevice || 'mlx5_0:1');
      setDecodeEndpoint(data.disaggregation?.decodeEndpoint || 'http://localhost:8200');
      setConfidentialEnabled(Boolean(data.confidential?.enabled));
      setConfidentialArch(data.confidential?.architecture || 'sev-snp-h100-cc');
      setQuantFormat(data.quantization?.format || 'fp8_e4m3');
      setOutlierMitigation(data.quantization?.outlierMitigation || 'hadamard-quarot');
      setFabricTopology(data.fabric?.topology || 'rail-dlb-oooddp');
      setSrv6UsidCarrier(data.fabric?.srv6UsidCarrier || 'fcbb:bb00:0202:0104:0040::');
      setAttentionBackend(data.attentionKernel?.backend || 'fa3-fp8-hadamard');
      setVllmRecipe(data.vllmRecipe || null);
      if (data.vllmRecipe) {
        setSelectedRecipeHfId(data.vllmRecipe.hfId || '');
        setRecipeHardware(data.vllmRecipe.hardware || 'auto');
        setRecipeVariant(data.vllmRecipe.variant || 'default');
        setRecipeStrategy(data.vllmRecipe.strategy || '');
        setRecipeHub(data.vllmRecipe.hub || 'huggingface');
        setRecipeFeatures(Array.isArray(data.vllmRecipe.features) ? data.vllmRecipe.features : []);
        setApplyRecipeToCompose(data.vllmRecipe.applyToCompose !== false);
      } else {
        setSelectedRecipeHfId('');
      }
      setVllmOffload(mergeOffloadUiState(data.vllmOffload));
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
          id: id || dataRef.current?.id || 'vllm',
          name: 'vLLM Engine',
          type: 'vllm',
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

  const loadRecipeCatalog = useCallback(async (searchQuery = '') => {
    setRecipeLoading(true);
    setRecipeError(null);
    try {
      const qs = new URLSearchParams({ limit: '30' });
      if (searchQuery.trim()) qs.set('q', searchQuery.trim());
      if (!catalogLoadedRef.current) qs.set('includeTaxonomy', '1');

      const res = await fetch(`/api/v1/vllm/recipes?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      setRecipeCatalog(Array.isArray(json.models) ? json.models : []);
      if (typeof json.total === 'number') setRecipeCatalogTotal(json.total);
      if (json.taxonomy) {
        catalogLoadedRef.current = true;
        if (json.taxonomy.hardwareProfiles) setHardwareProfiles(json.taxonomy.hardwareProfiles);
        if (json.taxonomy.strategies) setStrategiesMap(json.taxonomy.strategies);
      }
      if (json.recommendedHardware) {
        setRecommendedHardware(json.recommendedHardware);
      }
    } catch (err) {
      setRecipeError(err instanceof Error ? err.message : 'Failed to load vLLM recipes catalog');
    } finally {
      setRecipeLoading(false);
    }
  }, []);

  const loadRecipeMetadata = useCallback(async (hfId: string) => {
    if (!hfId.trim()) return;
    setSelectedRecipeHfId(hfId);
    setRecipeLoading(true);
    setRecipeError(null);
    try {
      const res = await fetch(`/api/v1/vllm/recipes?hfId=${encodeURIComponent(hfId)}`);
      const json = await res.json();
      if (!res.ok || !json.success || !json.recipe) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      const meta = json.recipe as VllmRecipeMetadata;
      setRecipeMeta(meta);
      if (json.recommendedHardware) {
        setRecommendedHardware(json.recommendedHardware);
      }
      const variantKeys = Object.keys(meta.variants || {});
      if (variantKeys.length > 0) {
        setRecipeVariant((prev) => (meta.variants[prev] ? prev : variantKeys[0]));
      } else {
        setRecipeVariant('default');
      }
      const featureKeys = Object.entries(meta.features || {})
        .filter(([, spec]) => !spec.optIn)
        .map(([k]) => k);
      setRecipeFeatures((prev) => (prev.length > 0 && vllmRecipe?.hfId === hfId ? prev : featureKeys));
    } catch (err) {
      setRecipeError(err instanceof Error ? err.message : 'Failed to load recipe metadata');
    } finally {
      setRecipeLoading(false);
    }
  }, [vllmRecipe?.hfId]);

  useEffect(() => {
    if (!showRecipes) return;
    const timer = setTimeout(() => {
      void loadRecipeCatalog(recipeSearch);
    }, 250);
    return () => clearTimeout(timer);
  }, [showRecipes, recipeSearch, loadRecipeCatalog]);

  const handleToggleRecipes = () => {
    const next = !showRecipes;
    setShowRecipes(next);
    if (next && selectedRecipeHfId && !recipeMeta) {
      void loadRecipeMetadata(selectedRecipeHfId);
    }
  };

  const handleResolveAndApplyRecipe = async () => {
    const targetHfId = selectedRecipeHfId || vllmRecipe?.hfId;
    if (!targetHfId) {
      setRecipeError('Select a model from recipes.vllm.ai first.');
      return;
    }

    let port = 8000;
    try {
      const u = new URL(endpoint.includes('://') ? endpoint : `http://${endpoint}`);
      if (u.port) port = parseInt(u.port, 10) || 8000;
    } catch {}

    setRecipeResolving(true);
    setRecipeError(null);
    try {
      const res = await fetch('/api/v1/vllm/recipes/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hfId: targetHfId,
          hardware: recipeHardware || 'auto',
          ...(recipeStrategy ? { strategy: recipeStrategy } : {}),
          ...(recipeVariant ? { variant: recipeVariant } : {}),
          ...(recipeFeatures.length > 0 ? { features: recipeFeatures } : {}),
          hub: recipeHub,
          port,
          applyToCompose: applyRecipeToCompose,
          ...(vllmOffload.enabled ? { offload: vllmOffload } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success || !json.recipe) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }

      const resolvedRecipe = json.recipe as VllmRecipeConfig;
      const modelId = resolvedRecipe.modelId || resolvedRecipe.hfId;
      const nextModels = models.includes(modelId) ? models : [modelId, ...models];
      const nextVision =
        Array.isArray(resolvedRecipe.tasks) &&
        resolvedRecipe.tasks.some((t) => /vision|multimodal|vlm/i.test(t))
          ? true
          : visionCapable;

      const mappedQuant = mapRecipePrecisionToQuantFormat(resolvedRecipe.precision);
      const nextQuant = mappedQuant
        ? {
            ...(dataRef.current?.quantization || {}),
            enabled: mappedQuant !== 'bf16',
            format: mappedQuant,
            outlierMitigation,
          }
        : undefined;

      setVllmRecipe(resolvedRecipe);
      setSelectedRecipeHfId(resolvedRecipe.hfId);
      setRecipeHardware(resolvedRecipe.hardware);
      if (resolvedRecipe.strategy) setRecipeStrategy(resolvedRecipe.strategy);
      if (resolvedRecipe.variant) setRecipeVariant(resolvedRecipe.variant);
      if (Array.isArray(resolvedRecipe.features)) setRecipeFeatures(resolvedRecipe.features);
      setSelectedModel(modelId);
      setModels(nextModels);
      if (nextVision !== visionCapable) setVisionCapable(nextVision);
      if (mappedQuant) setQuantFormat(mappedQuant);

      syncData({
        vllmRecipe: resolvedRecipe,
        selectedModel: modelId,
        models: nextModels,
        ...(nextVision !== visionCapable ? { visionCapable: nextVision } : {}),
        ...(typeof resolvedRecipe.contextLength === 'number'
          ? { maxContextTokens: resolvedRecipe.contextLength }
          : {}),
        ...(nextQuant ? { quantization: nextQuant } : {}),
      });
    } catch (err) {
      setRecipeError(err instanceof Error ? err.message : 'Failed to resolve recipe');
    } finally {
      setRecipeResolving(false);
    }
  };

  const handleClearRecipe = () => {
    setVllmRecipe(null);
    setSelectedRecipeHfId('');
    setRecipeMeta(null);
    setRecipeError(null);
    syncData({ vllmRecipe: undefined });
  };

  return (
    <div className="bg-gray-900 border-2 border-cyan-500 rounded-lg p-3.5 min-w-[280px] max-w-[340px] shadow-2xl transition hover:shadow-cyan-500/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-cyan-500 -left-2" />
      
      {/* Node Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <NodeHealthIndicator serviceName="vllm" />
            <span className="text-xl">⚡</span>
          </div>
          <div>
            <div className="font-bold text-cyan-400 text-sm flex items-center gap-1.5">
              <span>vLLM Engine</span>
            </div>
            <div className="text-[10px] text-gray-400 font-mono">PagedAttention Engine</div>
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
            title="Rescan vLLM models"
            className="nodrag p-1 text-gray-400 hover:text-cyan-400 hover:bg-gray-800 rounded-sm transition"
          >
            <svg className={`w-3.5 h-3.5 ${status === 'checking' ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </button>
        </div>
      </div>

      {/* Endpoint & Quick Ports */}
      <div className="space-y-2.5 text-xs text-gray-300">
        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-[11px] font-semibold text-gray-400">vLLM Server Endpoint</label>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={() => { setEndpoint('http://localhost:8000'); detectModels('http://localhost:8000'); }}
                className="nodrag text-[9px] px-1 py-0.2 rounded-sm bg-gray-800 hover:bg-cyan-900/50 text-cyan-300 font-mono"
              >
                :8000
              </button>
              <button
                type="button"
                onClick={() => { setEndpoint('http://localhost:8001'); detectModels('http://localhost:8001'); }}
                className="nodrag text-[9px] px-1 py-0.2 rounded-sm bg-gray-800 hover:bg-cyan-900/50 text-cyan-300 font-mono"
              >
                :8001
              </button>
            </div>
          </div>
          <input
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-cyan-500 rounded-sm p-1.5 text-white font-mono text-[11px] outline-hidden transition"
            value={endpoint}
            onChange={handleEndpointChange}
            placeholder="http://localhost:8000"
          />
        </div>

        {/* Discovered Models Selector */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-[11px] font-semibold text-gray-400">Active Routing Model</label>
            {models.length > 0 && (
              <span className="text-[10px] text-cyan-400 font-mono">{models.length} discovered</span>
            )}
          </div>

          {models.length > 0 ? (
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-cyan-500 rounded-sm p-1.5 text-white text-xs outline-hidden transition cursor-pointer"
              value={selectedModel}
              onChange={handleModelSelect}
            >
              <option value="*">🌟 Serve All Models (*) Universal Fallback</option>
              {models.map(m => {
                const detail = details.find(d => d.id === m);
                const size = detail?.size ? ` (${detail.size})` : '';
                return (
                  <option key={m} value={m}>
                    {m}{size}
                  </option>
                );
              })}
            </select>
          ) : (
            <div className="p-2 rounded-sm bg-gray-950 border border-gray-800 text-[11px] text-gray-400 flex items-center justify-between">
              <span>{status === 'checking' ? 'Querying vLLM /v1/models...' : 'No models detected on port 8000'}</span>
              <button
                onClick={() => detectModels(endpoint)}
                className="nodrag text-cyan-400 hover:underline text-[10px]"
              >
                Scan
              </button>
            </div>
          )}
        </div>

        {/* Discovered Models List / Chips */}
        {models.length > 0 && (
          <div className="bg-gray-950/80 rounded-sm border border-gray-800 p-2">
            <div className="flex justify-between items-center mb-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400">Discovered Models</span>
              <button
                onClick={() => setExpanded(!expanded)}
                className="nodrag text-[10px] text-cyan-400 hover:text-cyan-300"
              >
                {expanded ? 'Collapse' : `View All (${models.length})`}
              </button>
            </div>

            <div className={`space-y-1 overflow-y-auto ${expanded ? 'max-h-40' : 'max-h-20'}`}>
              {(expanded ? models : models.slice(0, 3)).map(m => (
                <div
                  key={m}
                  onClick={() => {
                    setSelectedModel(m);
                    syncData({ selectedModel: m });
                  }}
                  className={`nodrag text-[10px] p-1 rounded-sm flex items-center justify-between cursor-pointer transition ${
                    selectedModel === m ? 'bg-cyan-500/20 border border-cyan-500 text-cyan-200' : 'bg-gray-900/60 hover:bg-gray-800 text-gray-300'
                  }`}
                >
                  <span className="font-mono truncate max-w-[200px]" title={m}>{m}</span>
                  <span className="text-[9px] bg-cyan-950 text-cyan-400 border border-cyan-800/60 px-1 rounded-sm">
                    vLLM
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Disaggregated Serving & RDMA KV-Transfer Panel */}
        <div className="bg-gray-950/80 rounded-sm border border-gray-800 p-2 space-y-2">
          <div className="flex justify-between items-center">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-cyan-400 flex items-center gap-1">
              <span>⚡</span> RDMA & Disaggregation
            </span>
            <button
              type="button"
              onClick={() => setShowDisagg(!showDisagg)}
              className="nodrag text-[10px] text-gray-400 hover:text-cyan-300"
            >
              {showDisagg ? 'Hide' : disaggregationRole === 'colocated' ? 'Configure' : disaggregationRole}
            </button>
          </div>

          {showDisagg && (
            <div className="space-y-2 pt-1 border-t border-gray-800/80">
              <div>
                <label className="block text-[10px] font-semibold text-gray-400 mb-0.5">Serving Role</label>
                <select
                  className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[11px] outline-hidden"
                  value={disaggregationRole}
                  onChange={(e) => {
                    const next = e.target.value as any;
                    setDisaggregationRole(next);
                    const connector = next === 'colocated' ? 'none' : 'NixlConnector';
                    setKvConnector(connector);
                    syncData({
                      disaggregation: {
                        role: next,
                        kvConnector: connector,
                        kvCacheDtype,
                        tensorParallelSize,
                        rdmaDevice,
                        decodeEndpoint: next === 'pd-disaggregated' ? decodeEndpoint : undefined
                      }
                    });
                  }}
                >
                  <option value="colocated">Co-Located (Continuous Batching)</option>
                  <option value="prefill">Prefill Node (Compute-Bound Producer)</option>
                  <option value="decode">Decode Node (Bandwidth-Bound Consumer)</option>
                  <option value="pd-disaggregated">Coordinated P+D Pair (RDMA)</option>
                </select>
              </div>

              {disaggregationRole !== 'colocated' && (
                <>
                  <div className="grid grid-cols-2 gap-1.5">
                    <div>
                      <label className="block text-[10px] font-semibold text-gray-400 mb-0.5">KV Connector</label>
                      <select
                        className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] outline-hidden font-mono"
                        value={kvConnector}
                        onChange={(e) => {
                          const next = e.target.value as any;
                          setKvConnector(next);
                          syncData({
                            disaggregation: {
                              role: disaggregationRole,
                              kvConnector: next,
                              kvCacheDtype,
                              tensorParallelSize,
                              rdmaDevice,
                              decodeEndpoint: disaggregationRole === 'pd-disaggregated' ? decodeEndpoint : undefined
                            }
                          });
                        }}
                      >
                        <option value="NixlConnector">NIXL (GPUDirect)</option>
                        <option value="OffloadingConnector">Tiered Offload (HBM→RAM→NVMe)</option>
                        <option value="LMCacheConnectorV1">LMCache v1</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] font-semibold text-gray-400 mb-0.5">KV Cache Dtype</label>
                      <select
                        className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] outline-hidden font-mono"
                        value={kvCacheDtype}
                        onChange={(e) => {
                          const next = e.target.value as any;
                          setKvCacheDtype(next);
                          syncData({
                            disaggregation: {
                              role: disaggregationRole,
                              kvConnector,
                              kvCacheDtype: next,
                              tensorParallelSize,
                              rdmaDevice,
                              decodeEndpoint: disaggregationRole === 'pd-disaggregated' ? decodeEndpoint : undefined
                            }
                          });
                        }}
                      >
                        <option value="fp8_e4m3">fp8_e4m3 (50% BW)</option>
                        <option value="nvfp4">nvfp4 (E2M1+E4M3 28% BW)</option>
                        <option value="mxfp4">mxfp4 (OCP E2M1+E8M0)</option>
                        <option value="bf16">bf16 (Standard)</option>
                        <option value="auto">auto</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    <div>
                      <label className="block text-[10px] font-semibold text-gray-400 mb-0.5">Tensor Parallel (TP)</label>
                      <select
                        className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] outline-hidden font-mono"
                        value={tensorParallelSize}
                        onChange={(e) => {
                          const v = parseInt(e.target.value, 10);
                          setTensorParallelSize(v);
                          syncData({
                            disaggregation: {
                              role: disaggregationRole,
                              kvConnector,
                              kvCacheDtype,
                              tensorParallelSize: v,
                              rdmaDevice,
                              decodeEndpoint: disaggregationRole === 'pd-disaggregated' ? decodeEndpoint : undefined
                            }
                          });
                        }}
                      >
                        <option value={1}>TP=1</option>
                        <option value={2}>TP=2</option>
                        <option value={4}>TP=4 (H100)</option>
                        <option value={8}>TP=8 (HGX)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] font-semibold text-gray-400 mb-0.5">RoCEv2 / IB Device</label>
                      <input
                        type="text"
                        className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white font-mono text-[10px] outline-hidden"
                        value={rdmaDevice}
                        onChange={(e) => {
                          const next = e.target.value;
                          setRdmaDevice(next);
                          syncData({
                            disaggregation: {
                              role: disaggregationRole,
                              kvConnector,
                              kvCacheDtype,
                              tensorParallelSize,
                              rdmaDevice: next,
                              decodeEndpoint: disaggregationRole === 'pd-disaggregated' ? decodeEndpoint : undefined
                            }
                          });
                        }}
                        placeholder="mlx5_0:1"
                      />
                    </div>
                  </div>

                  {disaggregationRole === 'pd-disaggregated' && (
                    <div>
                      <label className="block text-[10px] font-semibold text-gray-400 mb-0.5">Decode Endpoint (Node B)</label>
                      <input
                        type="text"
                        className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white font-mono text-[10px] outline-hidden"
                        value={decodeEndpoint}
                        onChange={(e) => {
                          const next = e.target.value;
                          setDecodeEndpoint(next);
                          syncData({
                            disaggregation: {
                              role: 'pd-disaggregated',
                              kvConnector,
                              kvCacheDtype,
                              tensorParallelSize,
                              rdmaDevice,
                              decodeEndpoint: next
                            }
                          });
                        }}
                        placeholder="http://10.200.1.20:8200"
                      />
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Priority Slider */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-[11px] font-semibold text-gray-400">Router Priority</label>
            <span className="text-[11px] font-mono text-cyan-400">{priority}</span>
          </div>
          <input
            type="range"
            min="1"
            max="50"
            step="1"
            className="nodrag w-full accent-cyan-500 cursor-pointer"
            value={priority}
            onChange={handlePriorityChange}
          />
        </div>

        {/* Capabilities */}
        <div className="flex justify-between items-center bg-gray-900/60 p-2 rounded-sm border border-gray-800">
          <label className="text-[11px] font-semibold text-gray-400">Vision Capable (Multimodal)</label>
          <input
            type="checkbox"
            className="nodrag accent-cyan-500 w-3 h-3 cursor-pointer"
            checked={visionCapable}
            onChange={(e) => {
              setVisionCapable(e.target.checked);
              syncData({ visionCapable: e.target.checked });
            }}
          />
        </div>

        {/* Confidential TEE Enclave */}
        <div className="bg-gray-900/60 p-2 rounded-sm border border-gray-800 space-y-1.5">
          <div className="flex justify-between items-center">
            <label className="text-[11px] font-semibold text-emerald-400 flex items-center gap-1">
              <span>🔐</span> Confidential TEE Enclave
            </label>
            <input
              type="checkbox"
              className="nodrag accent-emerald-500 w-3 h-3 cursor-pointer"
              checked={confidentialEnabled}
              onChange={(e) => {
                const next = e.target.checked;
                setConfidentialEnabled(next);
                syncData({
                  confidential: {
                    enabled: next,
                    architecture: confidentialArch
                  }
                });
              }}
            />
          </div>
          {confidentialEnabled && (
            <select
              className="nodrag w-full bg-gray-950 border border-emerald-700/60 rounded-sm p-1 text-emerald-300 text-[10px] font-mono outline-hidden"
              value={confidentialArch}
              onChange={(e) => {
                const next = e.target.value;
                setConfidentialArch(next);
                syncData({
                  confidential: {
                    enabled: confidentialEnabled,
                    architecture: next
                  }
                });
              }}
            >
              <option value="sev-snp-h100-cc">AMD SEV-SNP + H100 CC-On</option>
              <option value="tdx-b200-tee-io">Intel TDX + B200 TEE-I/O</option>
            </select>
          )}
        </div>

        {/* Sub-4-Bit Microscaling & Hadamard Rotation (NVFP4 / MXFP4) */}
        <div className="bg-gray-900/60 p-2 rounded-sm border border-gray-800 space-y-1.5">
          <div className="flex justify-between items-center">
            <label className="text-[10px] font-semibold text-amber-400 flex items-center gap-1">
              <span>🧮</span> Precision &amp; Microscaling
            </label>
            <span className="text-[9px] font-mono text-amber-300/80">
              {quantFormat === 'nvfp4' ? '4.50b W4A4' : quantFormat === 'mxfp4' ? '4.25b W4A4' : quantFormat}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-amber-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
              value={quantFormat}
              onChange={(e) => {
                const next = e.target.value;
                setQuantFormat(next);
                syncData({
                  quantization: {
                    ...(dataRef.current?.quantization || {}),
                    enabled: next !== 'bf16',
                    format: next,
                    outlierMitigation
                  }
                });
              }}
            >
              <option value="fp8_e4m3">FP8 (E4M3 W8A8)</option>
              <option value="nvfp4">NVFP4 (16-el E2M1+E4M3)</option>
              <option value="mxfp4">OCP MXFP4 (32-el E8M0)</option>
              <option value="int4_awq">INT4-AWQ (W4A16)</option>
              <option value="bf16">BF16 (16-bit)</option>
            </select>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-amber-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
              value={outlierMitigation}
              onChange={(e) => {
                const next = e.target.value;
                setOutlierMitigation(next);
                syncData({
                  quantization: {
                    ...(dataRef.current?.quantization || {}),
                    enabled: quantFormat !== 'bf16',
                    format: quantFormat,
                    outlierMitigation: next
                  }
                });
              }}
            >
              <option value="hadamard-quarot">QuaRot FWHT (R1-R4)</option>
              <option value="spinquant">SpinQuant Learned H</option>
              <option value="svdquant">SVDQuant (Rank-16)</option>
              <option value="none">No Rotation (Naive)</option>
            </select>
          </div>
        </div>

        {/* Rail-Optimized Clos Fabric (BGP EVPN / SRv6 uSID / DLB + OOO-DDP) */}
        <div className="bg-gray-900/60 p-2 rounded-sm border border-gray-800 space-y-1.5">
          <div className="flex justify-between items-center">
            <label className="text-[10px] font-semibold text-indigo-400 flex items-center gap-1">
              <span>🕸️</span> Clos Fabric &amp; RoCEv2 Routing
            </label>
            <span className="text-[9px] font-mono text-indigo-300/80">
              {fabricTopology === 'rail-dlb-oooddp'
                ? '97.8% BusBW'
                : fabricTopology === 'rail-srv6-usid'
                ? '94.8% uSID'
                : fabricTopology === 'rail-pxn-ecmp'
                ? '82.1% PxN'
                : '41.0% ECMP'}
            </span>
          </div>
          <select
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-indigo-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
            value={fabricTopology}
            onChange={(e) => {
              const next = e.target.value;
              setFabricTopology(next);
              syncData({
                fabric: {
                  ...(dataRef.current?.fabric || {}),
                  enabled: true,
                  topology: next,
                  ncclPxn: next !== 'tor-static-ecmp',
                  bgpUnnumberedEvpn: next !== 'tor-static-ecmp',
                  srv6UsidCarrier: next === 'rail-srv6-usid' ? srv6UsidCarrier : undefined,
                  dlbPacketSpraying: next === 'rail-dlb-oooddp',
                  oooDdpEnabled: next === 'rail-dlb-oooddp',
                  qpsPerConnection: dataRef.current?.fabric?.qpsPerConnection ?? 4
                }
              });
            }}
          >
            <option value="rail-dlb-oooddp">Rail-Optimized + DLB Spraying (OOO-DDP)</option>
            <option value="rail-srv6-usid">Rail-Optimized + SRv6 uSID Spine Pinning</option>
            <option value="rail-pxn-ecmp">Rail-Optimized + NCCL PxN (4 QPs)</option>
            <option value="tor-static-ecmp">Standard ToR + Static 5-Tuple ECMP (1 QP)</option>
          </select>
          {fabricTopology === 'rail-srv6-usid' && (
            <input
              className="nodrag w-full bg-gray-950 border border-indigo-700/60 rounded-sm p-1 text-indigo-200 text-[10px] font-mono outline-hidden"
              value={srv6UsidCarrier}
              onChange={(e) => {
                const next = e.target.value;
                setSrv6UsidCarrier(next);
                syncData({
                  fabric: {
                    ...(dataRef.current?.fabric || {}),
                    enabled: true,
                    topology: fabricTopology,
                    ncclPxn: true,
                    bgpUnnumberedEvpn: true,
                    srv6UsidCarrier: next,
                    qpsPerConnection: dataRef.current?.fabric?.qpsPerConnection ?? 4
                  }
                });
              }}
              placeholder="fcbb:bb00:0202:0104:0040::"
            />
          )}
        </div>

        {/* FlashAttention-3 & Blackwell tcgen05 Kernel Controls */}
        <div className="pt-2 border-t border-gray-800 space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-semibold text-cyan-400 flex items-center gap-1">
              <span>⚡</span> Attention Kernel (FA3 / tcgen05)
            </label>
            <span className="text-[9px] font-mono text-cyan-300/80">
              {attentionBackend === 'blackwell-tcgen05-tmem'
                ? '3,080 TFLOPS (TMEM)'
                : attentionBackend === 'fa3-fp8-hadamard'
                ? '1,195 TFLOPS (FP8)'
                : attentionBackend === 'fa3-wgmma-tma'
                ? '742 TFLOPS (75%)'
                : attentionBackend === 'fa2-cp-async'
                ? '415 TFLOPS (42%)'
                : '312 TFLOPS (31.5%)'}
            </span>
          </div>
          <select
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
            value={attentionBackend}
            onChange={(e) => {
              const next = e.target.value;
              setAttentionBackend(next);
              const isBlackwell = next === 'blackwell-tcgen05-tmem';
              const isLegacy = next === 'fa2-cp-async' || next === 'pytorch-sdpa';
              syncData({
                attentionKernel: {
                  ...(dataRef.current?.attentionKernel || {}),
                  enabled: true,
                  backend: next,
                  smArch: isBlackwell ? 'sm_100a' : 'sm_90a',
                  mmaPrimitive: isBlackwell ? 'tcgen05.mma' : isLegacy ? 'mma.sync' : 'wgmma.mma_async',
                  tmaSwizzle: isLegacy ? 'none' : '128B',
                  warpSpecialized: !isLegacy,
                  pingPongSchedule: !isLegacy,
                  fp8HadamardIncoherent: next === 'fa3-fp8-hadamard' || isBlackwell,
                  blackwellTmem: isBlackwell,
                  ctaPair2Sm: isBlackwell,
                  pipelineStages: isBlackwell ? 4 : isLegacy ? 1 : 3,
                  producerMaxRegs: isLegacy ? 128 : 40,
                  consumerMaxRegs: isLegacy ? 128 : 232
                }
              });
            }}
          >
            <option value="blackwell-tcgen05-tmem">Blackwell SM100 tcgen05 + 256KB TMEM (2-CTA)</option>
            <option value="fa3-fp8-hadamard">FlashAttention-3 FP8 + Hadamard Ping-Pong (H100)</option>
            <option value="fa3-wgmma-tma">FlashAttention-3 BF16 (WGMMA + TMA 128B Swizzle)</option>
            <option value="fa2-cp-async">FlashAttention-2 BF16 (Synchronous mma.sync)</option>
            <option value="pytorch-sdpa">PyTorch Eager SDPA (Fallback)</option>
          </select>
        </div>

        {/* HBM + NVRAM Offloading (Tiered KV Cache & Weight Offloading) */}
        <div className="bg-gray-950/90 rounded-sm border border-purple-900/60 p-2 space-y-2">
          <div className="flex items-center justify-between gap-1">
            <label className="nodrag flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-purple-300 cursor-pointer">
              <input
                type="checkbox"
                className="nodrag accent-purple-500 w-3 h-3 cursor-pointer"
                checked={Boolean(vllmOffload.enabled)}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  const next = { ...vllmOffload, enabled };
                  setVllmOffload(next);
                  if (enabled) setShowOffload(true);
                  syncData({ vllmOffload: enabled ? next : undefined });
                }}
              />
              <span>💾 HBM + NVRAM Offload</span>
            </label>
            <div className="flex items-center gap-1.5">
              {vllmOffload.enabled && (
                <span className="text-[9px] font-mono bg-purple-500/20 text-purple-200 border border-purple-700/50 px-1 rounded-sm">
                  HBM {Math.round((vllmOffload.gpuMemoryUtilization ?? 0.9) * 100)}%
                  {vllmOffload.kvOffload?.enabled
                    ? vllmOffload.kvOffload.connector === 'LMCacheConnectorV1'
                      ? ' · LMCache'
                      : ` · Tier ${vllmOffload.kvOffload.cpuBytesToUseGb ?? 32}G`
                    : ''}
                  {vllmOffload.weightOffload?.mode === 'uva'
                    ? ` · UVA ${vllmOffload.weightOffload.cpuOffloadGb ?? 32}G`
                    : vllmOffload.weightOffload?.mode === 'prefetch'
                      ? ` · Prefetch ${vllmOffload.weightOffload.numInGroup ?? 2}/${vllmOffload.weightOffload.groupSize ?? 4}`
                      : ''}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowOffload(!showOffload)}
                className="nodrag text-[10px] text-purple-300 hover:text-purple-100 underline"
              >
                {showOffload ? 'Hide' : 'Configure'}
              </button>
            </div>
          </div>

          {showOffload && (
            <div className="space-y-2 pt-1.5 border-t border-gray-800">
              {/* Quick Presets */}
              <div className="flex flex-wrap gap-1">
                {(Object.keys(VLLM_OFFLOAD_PRESETS) as VllmOffloadPresetId[]).map((presetId) => {
                  const preset = VLLM_OFFLOAD_PRESETS[presetId];
                  return (
                    <button
                      key={presetId}
                      type="button"
                      title={preset.description}
                      onClick={() => {
                        const next = mergeOffloadUiState(preset.config);
                        setVllmOffload(next);
                        syncData({ vllmOffload: next });
                      }}
                      className="nodrag text-[9px] font-mono px-1.5 py-0.5 rounded-sm border bg-gray-900 border-gray-800 text-purple-200 hover:border-purple-500 transition"
                    >
                      {preset.shortLabel}
                    </button>
                  );
                })}
              </div>

              {/* HBM Utilization Slider */}
              <div>
                <div className="flex justify-between items-center mb-0.5">
                  <label className="text-[9px] font-semibold text-gray-400">
                    --gpu-memory-utilization (HBM Reserve)
                  </label>
                  <span className="text-[10px] font-mono text-purple-300">
                    {(vllmOffload.gpuMemoryUtilization ?? 0.9).toFixed(2)}
                  </span>
                </div>
                <input
                  type="range"
                  min="0.10"
                  max="0.98"
                  step="0.01"
                  className="nodrag w-full accent-purple-500 cursor-pointer"
                  value={vllmOffload.gpuMemoryUtilization ?? 0.9}
                  onChange={(e) => {
                    const next = {
                      ...vllmOffload,
                      enabled: true,
                      gpuMemoryUtilization: parseFloat(e.target.value),
                    };
                    setVllmOffload(next);
                    syncData({ vllmOffload: next });
                  }}
                />
              </div>

              {/* Tiered KV Cache Offload */}
              <div className="space-y-1.5 bg-gray-900/70 border border-gray-800 rounded-sm p-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[9px] font-semibold uppercase tracking-wider text-gray-300">
                    Tiered KV Cache Offload (HBM → RAM → NVRAM)
                  </span>
                </div>
                <select
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-purple-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                  value={
                    vllmOffload.kvOffload?.enabled
                      ? vllmOffload.kvOffload.connector || 'OffloadingConnector'
                      : 'none'
                  }
                  onChange={(e) => {
                    const connector = e.target.value as VllmKvOffloadConnector;
                    const kvEnabled = connector !== 'none';
                    const next: VllmOffloadConfig = {
                      ...vllmOffload,
                      enabled: true,
                      nvramMountPath:
                        connector === 'LMCacheConnectorV1'
                          ? vllmOffload.kvOffload?.lmcache?.localDiskPath || '/mnt/nvme/lmcache'
                          : vllmOffload.nvramMountPath || '/mnt/nvme/vllm-kv',
                      kvOffload: {
                        ...(vllmOffload.kvOffload || {}),
                        enabled: kvEnabled,
                        connector,
                      },
                    };
                    setVllmOffload(next);
                    syncData({ vllmOffload: next });
                  }}
                >
                  <option value="none">Disabled (KV Cache in HBM Only)</option>
                  <option value="OffloadingConnector">
                    OffloadingConnector (v0.14+ TieringOffloadingSpec)
                  </option>
                  <option value="LMCacheConnectorV1">
                    LMCacheConnectorV1 (NVMe / NVRAM Disk YAML)
                  </option>
                </select>

                {vllmOffload.kvOffload?.enabled &&
                  vllmOffload.kvOffload.connector !== 'none' && (
                    <div className="space-y-1.5 pt-1">
                      <div className="grid grid-cols-2 gap-1.5">
                        <div>
                          <label className="block text-[9px] text-gray-400 mb-0.5">kv_role</label>
                          <select
                            className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                            value={vllmOffload.kvOffload.kvRole || 'kv_both'}
                            onChange={(e) => {
                              const next: VllmOffloadConfig = {
                                ...vllmOffload,
                                enabled: true,
                                kvOffload: {
                                  ...(vllmOffload.kvOffload || {}),
                                  kvRole: e.target.value as VllmKvRole,
                                },
                              };
                              setVllmOffload(next);
                              syncData({ vllmOffload: next });
                            }}
                          >
                            <option value="kv_both">kv_both</option>
                            <option value="kv_producer">kv_producer</option>
                            <option value="kv_consumer">kv_consumer</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[9px] text-gray-400 mb-0.5">
                            Host RAM Stage (GiB)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={4096}
                            className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                            value={vllmOffload.kvOffload.cpuBytesToUseGb ?? 32}
                            onChange={(e) => {
                              const gb = Math.max(1, parseInt(e.target.value, 10) || 1);
                              const next: VllmOffloadConfig = {
                                ...vllmOffload,
                                enabled: true,
                                kvOffload: {
                                  ...(vllmOffload.kvOffload || {}),
                                  cpuBytesToUseGb: gb,
                                },
                              };
                              setVllmOffload(next);
                              syncData({ vllmOffload: next });
                            }}
                          />
                        </div>
                      </div>

                      {vllmOffload.kvOffload.connector === 'OffloadingConnector' && (
                        <>
                          <div className="flex items-center justify-between text-[9px] text-gray-400">
                            <span>
                              cpu_bytes_to_use:{' '}
                              <code className="text-purple-300">
                                {(
                                  Math.max(1, vllmOffload.kvOffload.cpuBytesToUseGb ?? 32) *
                                  1024 *
                                  1024 *
                                  1024
                                ).toLocaleString()}
                              </code>{' '}
                              B
                            </span>
                          </div>
                          <div>
                            <label className="block text-[9px] text-gray-400 mb-0.5">
                              secondary_tiers
                            </label>
                            <div className="flex gap-1">
                              {(['STORAGE', 'NVRAM', 'CXL'] as VllmSecondaryTier[]).map((tier) => {
                                const currentTiers =
                                  vllmOffload.kvOffload?.secondaryTiers || ['STORAGE'];
                                const active = currentTiers.includes(tier);
                                return (
                                  <button
                                    key={tier}
                                    type="button"
                                    onClick={() => {
                                      const nextTiers = active
                                        ? currentTiers.filter((t) => t !== tier)
                                        : [...currentTiers, tier];
                                      const safeTiers: VllmSecondaryTier[] =
                                        nextTiers.length > 0 ? nextTiers : ['STORAGE'];
                                      const next: VllmOffloadConfig = {
                                        ...vllmOffload,
                                        enabled: true,
                                        kvOffload: {
                                          ...(vllmOffload.kvOffload || {}),
                                          secondaryTiers: safeTiers,
                                        },
                                      };
                                      setVllmOffload(next);
                                      syncData({ vllmOffload: next });
                                    }}
                                    className={`nodrag text-[9px] font-mono px-1.5 py-0.5 rounded-sm border ${
                                      active
                                        ? 'bg-purple-500/25 border-purple-400 text-purple-200'
                                        : 'bg-gray-950 border-gray-800 text-gray-400'
                                    }`}
                                  >
                                    {tier}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                          <div className="grid grid-cols-2 gap-1">
                            <div>
                              <label className="block text-[9px] text-gray-400 mb-0.5">spec_name</label>
                              <select
                                className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[9px] font-mono outline-hidden"
                                value={vllmOffload.kvOffload.specName || 'TieringOffloadingSpec'}
                                onChange={(e) => {
                                  const specName = e.target.value as VllmKvOffloadSpecName;
                                  const next: VllmOffloadConfig = {
                                    ...vllmOffload,
                                    enabled: true,
                                    kvOffload: {
                                      ...(vllmOffload.kvOffload || {}),
                                      specName,
                                    },
                                  };
                                  setVllmOffload(next);
                                  syncData({ vllmOffload: next });
                                }}
                              >
                                <option value="TieringOffloadingSpec">TieringOffloadingSpec</option>
                                <option value="CPUOffloadingSpec">CPUOffloadingSpec</option>
                                <option value="FSOffloadingSpec">FSOffloadingSpec (cuFile GDS)</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[9px] text-gray-400 mb-0.5">block_size</label>
                              <select
                                className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[9px] font-mono outline-hidden"
                                value={vllmOffload.kvOffload.blockSize ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  const kvNext = { ...(vllmOffload.kvOffload || {}) };
                                  if (!raw) delete kvNext.blockSize;
                                  else kvNext.blockSize = parseInt(raw, 10);
                                  const next: VllmOffloadConfig = {
                                    ...vllmOffload,
                                    enabled: true,
                                    kvOffload: kvNext,
                                  };
                                  setVllmOffload(next);
                                  syncData({ vllmOffload: next });
                                }}
                              >
                                <option value="">Default</option>
                                <option value="16">16 (x86_64 4K)</option>
                                <option value="64">64 (ARM64 64K)</option>
                              </select>
                            </div>
                          </div>
                          <div>
                            <label className="block text-[9px] text-gray-400 mb-0.5">
                              Host NVRAM / NVMe Mount Path
                            </label>
                            <input
                              type="text"
                              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white font-mono text-[10px] outline-hidden"
                              value={vllmOffload.nvramMountPath || '/mnt/nvme/vllm-kv'}
                              onChange={(e) => {
                                const next: VllmOffloadConfig = {
                                  ...vllmOffload,
                                  enabled: true,
                                  nvramMountPath: e.target.value,
                                };
                                setVllmOffload(next);
                                syncData({ vllmOffload: next });
                              }}
                              placeholder="/mnt/nvme/vllm-kv"
                            />
                          </div>
                        </>
                      )}

                      {vllmOffload.kvOffload.connector === 'LMCacheConnectorV1' && (
                        <div className="space-y-1.5">
                          <div>
                            <label className="block text-[9px] text-gray-400 mb-0.5">
                              Local NVMe / NVRAM Disk Path (lmcache_config.yaml)
                            </label>
                            <input
                              type="text"
                              className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white font-mono text-[10px] outline-hidden"
                              value={vllmOffload.kvOffload.lmcache?.localDiskPath || '/mnt/nvme/lmcache'}
                              onChange={(e) => {
                                const diskPath = e.target.value;
                                const next: VllmOffloadConfig = {
                                  ...vllmOffload,
                                  enabled: true,
                                  nvramMountPath: diskPath,
                                  kvOffload: {
                                    ...(vllmOffload.kvOffload || {}),
                                    lmcache: {
                                      ...(vllmOffload.kvOffload?.lmcache || {}),
                                      localDiskPath: diskPath,
                                    },
                                  },
                                };
                                setVllmOffload(next);
                                syncData({ vllmOffload: next });
                              }}
                              placeholder="/mnt/nvme/lmcache"
                            />
                          </div>
                          <div className="grid grid-cols-3 gap-1">
                            <div>
                              <label className="block text-[9px] text-gray-400 mb-0.5">Disk (GiB)</label>
                              <input
                                type="number"
                                min={1}
                                max={65536}
                                className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                                value={vllmOffload.kvOffload.lmcache?.maxLocalDiskGb ?? 100}
                                onChange={(e) => {
                                  const next: VllmOffloadConfig = {
                                    ...vllmOffload,
                                    enabled: true,
                                    kvOffload: {
                                      ...(vllmOffload.kvOffload || {}),
                                      lmcache: {
                                        ...(vllmOffload.kvOffload?.lmcache || {}),
                                        maxLocalDiskGb: Math.max(1, parseInt(e.target.value, 10) || 100),
                                      },
                                    },
                                  };
                                  setVllmOffload(next);
                                  syncData({ vllmOffload: next });
                                }}
                              />
                            </div>
                            <div>
                              <label className="block text-[9px] text-gray-400 mb-0.5">CPU (GiB)</label>
                              <input
                                type="number"
                                min={1}
                                max={4096}
                                className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                                value={vllmOffload.kvOffload.lmcache?.maxLocalCpuGb ?? 16}
                                onChange={(e) => {
                                  const next: VllmOffloadConfig = {
                                    ...vllmOffload,
                                    enabled: true,
                                    kvOffload: {
                                      ...(vllmOffload.kvOffload || {}),
                                      lmcache: {
                                        ...(vllmOffload.kvOffload?.lmcache || {}),
                                        maxLocalCpuGb: Math.max(1, parseInt(e.target.value, 10) || 16),
                                      },
                                    },
                                  };
                                  setVllmOffload(next);
                                  syncData({ vllmOffload: next });
                                }}
                              />
                            </div>
                            <div>
                              <label className="block text-[9px] text-gray-400 mb-0.5">Chunk</label>
                              <input
                                type="number"
                                min={16}
                                max={4096}
                                className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                                value={vllmOffload.kvOffload.lmcache?.chunkSize ?? 256}
                                onChange={(e) => {
                                  const next: VllmOffloadConfig = {
                                    ...vllmOffload,
                                    enabled: true,
                                    kvOffload: {
                                      ...(vllmOffload.kvOffload || {}),
                                      lmcache: {
                                        ...(vllmOffload.kvOffload?.lmcache || {}),
                                        chunkSize: Math.max(16, parseInt(e.target.value, 10) || 256),
                                      },
                                    },
                                  };
                                  setVllmOffload(next);
                                  syncData({ vllmOffload: next });
                                }}
                              />
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
              </div>

              {/* Model Weight Offloading */}
              <div className="space-y-1.5 bg-gray-900/70 border border-gray-800 rounded-sm p-1.5">
                <span className="block text-[9px] font-semibold uppercase tracking-wider text-gray-300">
                  Model Weight Offloading (Weights &gt; HBM)
                </span>
                <select
                  className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-purple-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                  value={vllmOffload.weightOffload?.mode || 'none'}
                  onChange={(e) => {
                    const mode = e.target.value as VllmWeightOffloadMode;
                    const next: VllmOffloadConfig = {
                      ...vllmOffload,
                      enabled: true,
                      weightOffload: {
                        ...(vllmOffload.weightOffload || {}),
                        mode,
                      },
                    };
                    setVllmOffload(next);
                    syncData({ vllmOffload: next });
                  }}
                >
                  <option value="none">None (Model Weights Fit in HBM)</option>
                  <option value="uva">Zero-Copy UVA / CXL (--cpu-offload-gb)</option>
                  <option value="prefetch">Async Layerwise Prefetch (--offload-backend prefetch)</option>
                </select>

                {vllmOffload.weightOffload?.mode === 'uva' && (
                  <div>
                    <label className="block text-[9px] text-gray-400 mb-0.5">
                      --cpu-offload-gb (Host RAM / CXL NVRAM GiB)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={4096}
                      className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                      value={vllmOffload.weightOffload.cpuOffloadGb ?? 32}
                      onChange={(e) => {
                        const next: VllmOffloadConfig = {
                          ...vllmOffload,
                          enabled: true,
                          weightOffload: {
                            ...(vllmOffload.weightOffload || {}),
                            mode: 'uva',
                            cpuOffloadGb: Math.max(1, parseInt(e.target.value, 10) || 32),
                          },
                        };
                        setVllmOffload(next);
                        syncData({ vllmOffload: next });
                      }}
                    />
                  </div>
                )}

                {vllmOffload.weightOffload?.mode === 'prefetch' && (
                  <div className="grid grid-cols-3 gap-1">
                    <div>
                      <label className="block text-[9px] text-gray-400 mb-0.5">group_size</label>
                      <input
                        type="number"
                        min={1}
                        max={256}
                        className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                        value={vllmOffload.weightOffload.groupSize ?? 4}
                        onChange={(e) => {
                          const groupSize = Math.max(1, parseInt(e.target.value, 10) || 4);
                          const next: VllmOffloadConfig = {
                            ...vllmOffload,
                            enabled: true,
                            weightOffload: {
                              ...(vllmOffload.weightOffload || {}),
                              mode: 'prefetch',
                              groupSize,
                            },
                          };
                          setVllmOffload(next);
                          syncData({ vllmOffload: next });
                        }}
                      />
                    </div>
                    <div>
                      <label className="block text-[9px] text-gray-400 mb-0.5">num_in_group</label>
                      <input
                        type="number"
                        min={1}
                        max={256}
                        className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                        value={vllmOffload.weightOffload.numInGroup ?? 2}
                        onChange={(e) => {
                          const numInGroup = Math.max(1, parseInt(e.target.value, 10) || 2);
                          const next: VllmOffloadConfig = {
                            ...vllmOffload,
                            enabled: true,
                            weightOffload: {
                              ...(vllmOffload.weightOffload || {}),
                              mode: 'prefetch',
                              numInGroup,
                            },
                          };
                          setVllmOffload(next);
                          syncData({ vllmOffload: next });
                        }}
                      />
                    </div>
                    <div>
                      <label className="block text-[9px] text-gray-400 mb-0.5">prefetch_step</label>
                      <input
                        type="number"
                        min={1}
                        max={64}
                        className="nodrag w-full bg-gray-950 border border-gray-700 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                        value={vllmOffload.weightOffload.prefetchStep ?? 1}
                        onChange={(e) => {
                          const prefetchStep = Math.max(1, parseInt(e.target.value, 10) || 1);
                          const next: VllmOffloadConfig = {
                            ...vllmOffload,
                            enabled: true,
                            weightOffload: {
                              ...(vllmOffload.weightOffload || {}),
                              mode: 'prefetch',
                              prefetchStep,
                            },
                          };
                          setVllmOffload(next);
                          syncData({ vllmOffload: next });
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Apply to Compose Toggle */}
              <label className="nodrag flex items-center justify-between text-[10px] bg-gray-900/70 border border-gray-800 rounded-sm px-2 py-1 cursor-pointer">
                <span className="text-gray-300">Apply to Docker Compose Override</span>
                <input
                  type="checkbox"
                  className="nodrag accent-purple-500 w-3 h-3"
                  checked={vllmOffload.applyToCompose !== false}
                  onChange={(e) => {
                    const next: VllmOffloadConfig = {
                      ...vllmOffload,
                      applyToCompose: e.target.checked,
                    };
                    setVllmOffload(next);
                    if (next.enabled) {
                      syncData({ vllmOffload: next });
                    }
                  }}
                />
              </label>

              {/* Live vllm serve CLI Preview */}
              {(() => {
                const previewCfg: VllmOffloadConfig = { ...vllmOffload, enabled: true };
                const cliPreview = [
                  'vllm',
                  'serve',
                  selectedModel !== '*' ? selectedModel : '<model_name>',
                  ...buildVllmOffloadServeArgs(previewCfg),
                ].join(' ');
                const lmcPreview = isLmCacheActive(previewCfg)
                  ? generateLmCacheConfigYaml(previewCfg, { containerMode: false })
                  : undefined;
                return (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[9px] text-gray-400">
                      <span>Generated vLLM CLI Flags</span>
                      <button
                        type="button"
                        onClick={() => {
                          if (typeof navigator !== 'undefined' && navigator.clipboard) {
                            void navigator.clipboard.writeText(cliPreview);
                            setOffloadCopied(true);
                            setTimeout(() => setOffloadCopied(false), 1500);
                          }
                        }}
                        className="nodrag text-purple-300 hover:text-purple-100"
                      >
                        {offloadCopied ? 'Copied!' : 'Copy'}
                      </button>
                    </div>
                    <pre className="nodrag bg-gray-900 border border-gray-800 rounded-sm p-1.5 text-[9px] font-mono text-purple-200 overflow-x-auto max-h-24 whitespace-pre-wrap break-all">
                      {cliPreview}
                    </pre>
                    {lmcPreview && (
                      <pre className="nodrag bg-gray-900 border border-purple-900/50 rounded-sm p-1.5 text-[9px] font-mono text-gray-300 overflow-x-auto max-h-20 whitespace-pre-wrap">
                        {lmcPreview}
                      </pre>
                    )}
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* vLLM Recipes (recipes.vllm.ai) Hardware-Tuned Launch Builder */}
        <div className="bg-gray-950/90 rounded-sm border border-cyan-900/60 p-2 space-y-2">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-cyan-300 flex items-center gap-1">
              <span>🍳</span> vLLM Recipe
            </span>
            <div className="flex items-center gap-1">
              {vllmRecipe?.applyToCompose !== false && vllmRecipe?.hfId && (
                <span className="text-[9px] font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-700/50 px-1 rounded-sm">
                  Compose
                </span>
              )}
              <button
                type="button"
                onClick={handleToggleRecipes}
                className="nodrag text-[10px] text-cyan-400 hover:text-cyan-200 underline"
              >
                {showRecipes
                  ? 'Hide'
                  : vllmRecipe?.hfId
                    ? 'Edit Recipe'
                    : 'Browse 567+'}
              </button>
            </div>
          </div>

          {!showRecipes && vllmRecipe?.hfId && (
            <div className="text-[10px] font-mono text-gray-300 bg-gray-900/80 border border-gray-800 rounded-sm px-2 py-1 truncate" title={`${vllmRecipe.hfId} · ${vllmRecipe.variant || 'default'} · ${vllmRecipe.hardware}`}>
              {vllmRecipe.hfId} · {vllmRecipe.variant || 'default'} · {vllmRecipe.hardware}
            </div>
          )}

          {showRecipes && (
            <div className="space-y-2 pt-1 border-t border-gray-800">
              {/* Quick Picks */}
              <div className="flex flex-wrap gap-1">
                {QUICK_VLLM_RECIPES.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => void loadRecipeMetadata(id)}
                    className={`nodrag text-[9px] font-mono px-1.5 py-0.5 rounded-sm border transition ${
                      selectedRecipeHfId === id
                        ? 'bg-cyan-500/25 border-cyan-400 text-cyan-200'
                        : 'bg-gray-900 border-gray-800 text-gray-300 hover:border-cyan-700'
                    }`}
                  >
                    {id.split('/')[1]}
                  </button>
                ))}
              </div>

              {/* Search Input + Catalog Select */}
              <input
                type="text"
                value={recipeSearch}
                onChange={(e) => setRecipeSearch(e.target.value)}
                placeholder={`Search ${recipeCatalogTotal > 0 ? recipeCatalogTotal : '567+'} recipes.vllm.ai models...`}
                className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white font-mono text-[10px] outline-hidden"
              />

              <select
                className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                value={selectedRecipeHfId}
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) void loadRecipeMetadata(id);
                }}
              >
                <option value="">
                  {recipeLoading ? 'Loading catalog...' : '-- Pick a recipe model --'}
                </option>
                {recipeCatalog.map((entry) => (
                  <option key={entry.hf_id} value={entry.hf_id}>
                    {entry.hf_id} ({entry.provider})
                  </option>
                ))}
              </select>

              {/* Hardware + Variant + Strategy */}
              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label className="block text-[9px] font-semibold text-gray-400 mb-0.5">Hardware Target</label>
                  <select
                    className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                    value={recipeHardware}
                    onChange={(e) => setRecipeHardware(e.target.value)}
                  >
                    <option value="auto">
                      Auto-Detect ({recommendedHardware?.hardware || 'host GPU'})
                    </option>
                    {Object.entries(hardwareProfiles).map(([slug, hw]) => {
                      const verified = recipeMeta?.verifiedHardware?.[slug];
                      return (
                        <option key={slug} value={slug}>
                          {hw.brand} {hw.display_name}{verified ? ' ✓' : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div>
                  <label className="block text-[9px] font-semibold text-gray-400 mb-0.5">Variant</label>
                  <select
                    className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                    value={recipeVariant}
                    onChange={(e) => setRecipeVariant(e.target.value)}
                  >
                    {recipeMeta && Object.keys(recipeMeta.variants).length > 0 ? (
                      Object.entries(recipeMeta.variants).map(([vKey, v]) => (
                        <option key={vKey} value={vKey}>
                          {v.label || vKey}
                          {v.precision ? ` (${v.precision})` : ''}
                          {v.vram_minimum_gb ? ` · ${v.vram_minimum_gb}GB` : ''}
                        </option>
                      ))
                    ) : (
                      <option value="default">default</option>
                    )}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label className="block text-[9px] font-semibold text-gray-400 mb-0.5">Strategy</label>
                  <select
                    className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                    value={recipeStrategy}
                    onChange={(e) => setRecipeStrategy(e.target.value)}
                  >
                    <option value="">Recipe Default</option>
                    {Object.entries(strategiesMap).map(([sKey, s]) => (
                      <option key={sKey} value={sKey}>
                        {s.short_label || s.display_name} ({s.deploy_type})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[9px] font-semibold text-gray-400 mb-0.5">Model Hub</label>
                  <select
                    className="nodrag w-full bg-gray-900 border border-gray-700 focus:border-cyan-500 rounded-sm p-1 text-white text-[10px] font-mono outline-hidden"
                    value={recipeHub}
                    onChange={(e) => setRecipeHub(e.target.value as 'huggingface' | 'modelscope')}
                  >
                    <option value="huggingface">Hugging Face</option>
                    <option value="modelscope">ModelScope</option>
                  </select>
                </div>
              </div>

              {/* Recipe Features */}
              {recipeMeta && Object.keys(recipeMeta.features).length > 0 && (
                <div className="space-y-1">
                  <label className="block text-[9px] font-semibold text-gray-400">Features</label>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(recipeMeta.features).map(([fKey, fSpec]) => {
                      const checked = recipeFeatures.includes(fKey);
                      return (
                        <label
                          key={fKey}
                          title={fSpec.description || fKey}
                          className="nodrag inline-flex items-center gap-1 text-[9px] font-mono bg-gray-900 border border-gray-800 px-1.5 py-0.5 rounded-sm cursor-pointer text-gray-200"
                        >
                          <input
                            type="checkbox"
                            className="nodrag accent-cyan-500 w-2.5 h-2.5"
                            checked={checked}
                            onChange={(e) => {
                              setRecipeFeatures((prev) =>
                                e.target.checked
                                  ? Array.from(new Set([...prev, fKey]))
                                  : prev.filter((k) => k !== fKey)
                              );
                            }}
                          />
                          <span>{fKey}{fSpec.optIn ? ' (opt)' : ''}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Apply to Docker Compose toggle */}
              <label className="nodrag flex items-center justify-between text-[10px] bg-gray-900/70 border border-gray-800 rounded-sm px-2 py-1 cursor-pointer">
                <span className="text-gray-300">Use real vLLM image in Docker Compose</span>
                <input
                  type="checkbox"
                  className="nodrag accent-emerald-500 w-3 h-3"
                  checked={applyRecipeToCompose}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setApplyRecipeToCompose(checked);
                    if (vllmRecipe) {
                      const nextRecipe = { ...vllmRecipe, applyToCompose: checked };
                      setVllmRecipe(nextRecipe);
                      syncData({ vllmRecipe: nextRecipe });
                    }
                  }}
                />
              </label>

              {/* Resolve & Apply / Clear Actions */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={recipeResolving || !selectedRecipeHfId}
                  onClick={() => void handleResolveAndApplyRecipe()}
                  className="nodrag flex-1 py-1 px-2 rounded-sm bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-[10px] font-semibold transition"
                >
                  {recipeResolving ? 'Resolving Recipe...' : 'Resolve & Apply Recipe'}
                </button>
                {vllmRecipe?.hfId && (
                  <button
                    type="button"
                    onClick={handleClearRecipe}
                    className="nodrag py-1 px-2 rounded-sm bg-gray-800 hover:bg-red-900/60 text-red-300 text-[10px] border border-gray-700 transition"
                  >
                    Clear
                  </button>
                )}
              </div>

              {recipeError && (
                <div className="text-[10px] text-red-400 bg-red-950/50 border border-red-800/60 rounded-sm p-1.5">
                  {recipeError}
                </div>
              )}

              {vllmRecipe?.adjusted && vllmRecipe.adjusted.length > 0 && (
                <div className="text-[9px] text-amber-300 bg-amber-950/40 border border-amber-800/60 rounded-sm p-1.5 space-y-0.5">
                  <div className="font-semibold">Hardware adjustment notice:</div>
                  {vllmRecipe.adjusted.map((adj, idx) => (
                    <div key={idx}>
                      {adj.param}: {adj.requested} → {adj.used} ({adj.reason})
                    </div>
                  ))}
                </div>
              )}

              {vllmRecipe?.command && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[9px] text-gray-400">
                    <span>Resolved Launch Command</span>
                    <div className="flex items-center gap-2">
                      {vllmRecipe.pageUrl && (
                        <a
                          href={vllmRecipe.pageUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="nodrag text-cyan-400 hover:underline"
                        >
                          recipes.vllm.ai ↗
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (typeof navigator !== 'undefined' && navigator.clipboard && vllmRecipe.command) {
                            void navigator.clipboard.writeText(vllmRecipe.command);
                            setRecipeCopied(true);
                            setTimeout(() => setRecipeCopied(false), 1500);
                          }
                        }}
                        className="nodrag text-cyan-300 hover:text-cyan-100"
                      >
                        {recipeCopied ? 'Copied!' : 'Copy'}
                      </button>
                    </div>
                  </div>
                  <pre className="nodrag bg-gray-900 border border-gray-800 rounded-sm p-1.5 text-[9px] font-mono text-cyan-200 overflow-x-auto max-h-24 whitespace-pre-wrap">
                    {vllmRecipe.command}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <Handle type="source" position={Position.Right} className="w-3.5 h-3.5 bg-cyan-500 -right-2" />
    </div>
  );
}
