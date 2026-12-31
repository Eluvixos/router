/**
 * Browser-safe vLLM Recipes (`https://recipes.vllm.ai/`) client, hardware auto-mapper,
 * and shell/Compose launch manifest generators.
 *
 * IMPORTANT: Must contain ZERO `node:*` imports so browser/client bundles
 * (`VllmNode.tsx`, `compiler.ts`, `diagnostics.ts`) can import types and helpers safely.
 */

import { fetchWithSafeRedirects } from './fetch-redirects.js';
import { readCappedJson } from './fetch-policy.js';
import {
  escapeShellArg,
  sanitizePositiveInt,
  sanitizeSafeIdentifier,
} from './shell-utils.js';
import {
  generateLmCacheConfigYaml,
  isLmCacheActive,
  isVllmOffloadActive,
  mergeVllmOffloadArgs,
  needsNvramStorageMount,
  resolveOffloadContainerNvramPath,
  resolveOffloadHostNvramPath,
  sanitizeVllmConfigFilePath,
  type VllmOffloadConfig,
} from './vllm-offload.js';

export const VLLM_RECIPES_BASE_URL = 'https://recipes.vllm.ai';
export const LASTKV_1L_FEATURE_KEY = 'lastkv_1l';
export const LASTKV_DEFAULT_CUDA_IMAGE = 'ghcr.io/eluvixos/vllm-lastkv:v0.11.0-lastkv1';

export function resolveLastKvOverlayForVendor(
  vendor: 'nvidia' | 'amd' | 'cpu',
  enabled?: boolean
): {
  active: boolean;
  dockerImageOverride?: string;
  extraArgs: string[];
  adjustment?: VllmRecipeAdjustment;
} {
  if (!enabled) return { active: false, extraArgs: [] };
  if (vendor !== 'nvidia') {
    return {
      active: false,
      extraArgs: [],
      adjustment: {
        param: 'features.lastkv_1l',
        requested: 'enabled',
        used: 'disabled',
        reason:
          'LastKV 1L Triton attention kernels currently require NVIDIA CUDA; auto-fell back to standard full-KV vLLM image.',
      },
    };
  }
  return {
    active: true,
    dockerImageOverride: LASTKV_DEFAULT_CUDA_IMAGE,
    extraArgs: ['--block-size', '64', '--enable-prefix-caching'],
  };
}

export type VllmRecipeHub = 'huggingface' | 'modelscope';

export interface VllmRecipeCatalogEntry {
  hf_id: string;
  title: string;
  provider: string;
  url: string;
  json: string;
}

export interface VllmRecipeHardwareProfile {
  id: string;
  brand: string;
  generation?: string;
  compute_arch?: string | null;
  display_name: string;
  description?: string;
  gpu_count: number;
  vram_gb: number;
  multi_node?: boolean;
  docker_image?: string | null;
  restricted?: boolean;
  scalable?: boolean;
}

export interface VllmRecipeStrategySpec {
  name: string;
  deploy_type: 'single_node' | 'multi_node';
  display_name: string;
  short_label?: string;
  orientation?: string;
  description?: string;
  hardware_match?: Record<string, unknown>;
  vllm_args?: string[];
  parallel_flag?: string;
  env?: Record<string, string>;
}

export interface VllmRecipeVariant {
  key: string;
  model_id?: string;
  precision?: string;
  label?: string;
  vram_minimum_gb?: number;
  description?: string;
  extra_args?: string[];
  json?: string;
}

export interface VllmRecipeFeatureSpec {
  key: string;
  description?: string;
  args?: string[];
  optIn?: boolean;
}

export interface VllmRecipeAdjustment {
  param: string;
  requested: string;
  used: string;
  reason: string;
}

export interface VllmRecipeResolvedCommand {
  hf_id: string;
  hardware: string;
  strategy: string;
  variant: string;
  hub?: VllmRecipeHub | string;
  checkpoint_url?: string;
  node_count?: number;
  deploy_type?: 'single_node' | 'multi_node';
  env?: Record<string, string>;
  docker_image?: string | null;
  command?: string;
  argv?: string[];
  docker_command?: string;
  docker_argv?: string[];
  head_command?: string;
  worker_command?: string;
  worker_commands?: string[];
  head_argv?: string[];
  worker_argv?: string[];
  strategy_spec?: VllmRecipeStrategySpec;
  hardware_profile?: Partial<VllmRecipeHardwareProfile>;
  selection?: {
    hardware?: string;
    variant?: string;
    strategy?: string;
    nodes?: number;
    features?: string[];
    modes?: Record<string, unknown>;
    advanced?: unknown[];
    frontend?: string;
    kv_offload?: unknown;
    pd?: unknown;
    preset?: string | null;
    point?: unknown;
    adjusted?: VllmRecipeAdjustment[];
  };
  page_url?: string;
  markdown_url?: string;
}

export interface VllmRecipeMetadata {
  hf_id: string;
  title: string;
  provider: string;
  description: string;
  tasks: string[];
  performanceHeadline?: string;
  minVllmVersion?: string;
  architecture?: string;
  parameterCount?: string;
  activeParameters?: string;
  contextLength?: number;
  verifiedHardware: Record<string, string>;
  supportedHardware: string[];
  variants: Record<string, VllmRecipeVariant>;
  features: Record<string, VllmRecipeFeatureSpec>;
  optInFeatures: string[];
  defaultCommand?: VllmRecipeResolvedCommand;
  guide?: string;
}

export interface VllmRecipeConfig {
  hfId: string;
  hardware: string;
  strategy?: string;
  variant?: string;
  hub?: VllmRecipeHub;
  features?: string[];
  preset?: string;
  modelId?: string;
  command?: string;
  argv?: string[];
  headCommand?: string;
  workerCommand?: string;
  dockerImage?: string;
  dockerCommand?: string;
  dockerArgv?: string[];
  env?: Record<string, string>;
  deployType?: 'single_node' | 'multi_node';
  nodeCount?: number;
  vramMinimumGb?: number;
  contextLength?: number;
  tasks?: string[];
  precision?: string;
  minVllmVersion?: string;
  applyToCompose?: boolean;
  extraArgs?: string[];
  adjusted?: VllmRecipeAdjustment[];
  pageUrl?: string;
  markdownUrl?: string;
  resolvedAt?: string;
}

export interface VllmRecipeQueryParams {
  hardware?: string;
  strategy?: string;
  variant?: string;
  features?: string[];
  preset?: string;
  hub?: VllmRecipeHub;
}

export interface GpuHardwareMappingInput {
  vendor: 'NVIDIA' | 'AMD' | 'APPLE' | 'INTEL' | 'CPU';
  model: string;
  count?: number;
  vramTotalGb?: number;
}

export interface GpuHardwareMappingResult {
  hardware: string;
  exactMatch: boolean;
  reason: string;
  suggestedTpSize?: number;
}

// ---------------------------------------------------------------------------
// Validation & Sanitization Helpers
// ---------------------------------------------------------------------------

const HF_ID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Validates a Hugging Face model ID in `<org>/<repo>` form and prevents
 * path traversal or query/fragment injection.
 */
export function validateVllmRecipeHfId(hfId: string): string {
  if (typeof hfId !== 'string') {
    throw new Error('vLLM recipe hfId must be a string in "<org>/<repo>" format.');
  }
  const trimmed = hfId.trim();
  const parts = trimmed.split('/');
  if (
    parts.length !== 2 ||
    !parts[0] ||
    !parts[1] ||
    parts[0].includes('..') ||
    parts[1].includes('..') ||
    !HF_ID_SEGMENT_RE.test(parts[0]) ||
    !HF_ID_SEGMENT_RE.test(parts[1])
  ) {
    throw new Error(
      `Invalid vLLM recipe hfId "${trimmed}": expected "<org>/<repo>" with alphanumeric, dot, underscore, or hyphen characters.`
    );
  }
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Validates a recipe query slug (hardware, strategy, variant, preset, feature).
 */
export function sanitizeVllmRecipeSlug(raw: string, fieldName = 'slug'): string {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid vLLM recipe ${fieldName}: must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || !SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid vLLM recipe ${fieldName} "${trimmed}".`);
  }
  return trimmed;
}

/**
 * Sanitizes a Docker image reference for shell/YAML emission.
 */
export function sanitizeDockerImageRef(
  raw: unknown,
  fallback = 'vllm/vllm-openai:latest'
): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || !DOCKER_IMAGE_RE.test(trimmed)) {
    return fallback;
  }
  // L14: recipe data must not point at arbitrary registries.
  const allowed = /^(vllm\/|rocm\/|nvcr\.io\/nvidia\/|quay\.io\/(ascend|vllm)\/|docker\.io\/(vllm|rocm)\/)/i;
  if (!allowed.test(trimmed)) return fallback;
  return trimmed;
}

/**
 * Validates a POSIX environment variable identifier. Returns null if invalid.
 */
const DANGEROUS_ENV_RE = /^(LD_.*|DYLD_.*|PATH|PYTHONPATH|PYTHONHOME|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|GIT_SSH_COMMAND|RUBYOPT|PERL5OPT|HF_TOKEN|.*(_TOKEN|_SECRET|_PASSWORD|_API_KEY))$/;
export function sanitizeEnvVarName(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ENV_NAME_RE.test(trimmed) || DANGEROUS_ENV_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeControlChars(raw: unknown): string {
  return String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * Builds the canonical `recipes.vllm.ai` `.json` endpoint URL for a model and options.
 */
export function buildVllmRecipeUrl(
  hfId: string,
  params?: VllmRecipeQueryParams
): string {
  const validHfId = validateVllmRecipeHfId(hfId);
  const [org, repo] = validHfId.split('/');
  const url = new URL(`${VLLM_RECIPES_BASE_URL}/${org}/${repo}.json`);

  if (params) {
    if (params.hardware) {
      url.searchParams.set('hardware', sanitizeVllmRecipeSlug(params.hardware, 'hardware'));
    }
    if (params.strategy) {
      url.searchParams.set('strategy', sanitizeVllmRecipeSlug(params.strategy, 'strategy'));
    }
    if (params.variant) {
      url.searchParams.set('variant', sanitizeVllmRecipeSlug(params.variant, 'variant'));
    }
    if (params.preset) {
      url.searchParams.set('preset', sanitizeVllmRecipeSlug(params.preset, 'preset'));
    }
    if (params.hub) {
      if (params.hub !== 'huggingface' && params.hub !== 'modelscope') {
        throw new Error(`Invalid vLLM recipe hub "${params.hub}".`);
      }
      url.searchParams.set('hub', params.hub);
    }
    if (Array.isArray(params.features) && params.features.length > 0) {
      const cleanFeatures = params.features
        .map((f) => sanitizeVllmRecipeSlug(f, 'feature'))
        .sort();
      url.searchParams.set('features', cleanFeatures.join(','));
    }
  }

  return url.toString();
}

// ---------------------------------------------------------------------------
// Hardware Auto-Mapper (`detectGpuHardware()` -> `recipes.vllm.ai` taxonomy)
// ---------------------------------------------------------------------------

/**
 * Maps host GPU hardware detected by `detectGpuHardware()` into a `recipes.vllm.ai`
 * hardware profile slug.
 */
export function mapGpuInfoToVllmRecipeHardware(
  gpu: GpuHardwareMappingInput
): GpuHardwareMappingResult {
  const vendor = gpu.vendor;
  const modelLower = String(gpu.model || '').toLowerCase();
  const count = Math.max(1, Number(gpu.count) || 1);
  const vram = Number(gpu.vramTotalGb) || 0;

  if (vendor === 'NVIDIA') {
    if (modelLower.includes('vr200') || modelLower.includes('rubin')) {
      return { hardware: 'vr200', exactMatch: true, reason: `Matched NVIDIA Vera Rubin (${gpu.model}).` };
    }
    if (modelLower.includes('dgx station') || (modelLower.includes('gb300') && count === 1)) {
      return {
        hardware: modelLower.includes('dgx station') ? 'dgx_station_gb300' : 'gb300',
        exactMatch: true,
        reason: `Matched NVIDIA GB300 profile (${gpu.model}).`,
      };
    }
    if (modelLower.includes('gb300')) {
      return { hardware: 'gb300', exactMatch: true, reason: `Matched NVIDIA GB300 NVL4 (${gpu.model}).` };
    }
    if (modelLower.includes('b300')) {
      return { hardware: 'b300', exactMatch: true, reason: `Matched NVIDIA B300 (${gpu.model}).` };
    }
    if (modelLower.includes('dgx spark') || modelLower.includes('gb10')) {
      return { hardware: 'dgx_spark_gb10', exactMatch: true, reason: `Matched NVIDIA DGX Spark GB10 (${gpu.model}).` };
    }
    if (modelLower.includes('gb200')) {
      return { hardware: 'gb200', exactMatch: true, reason: `Matched NVIDIA GB200 NVL4 (${gpu.model}).` };
    }
    if (modelLower.includes('b200')) {
      return { hardware: 'b200', exactMatch: true, reason: `Matched NVIDIA B200 (${gpu.model}).` };
    }
    if (modelLower.includes('h200')) {
      return { hardware: 'h200', exactMatch: true, reason: `Matched NVIDIA H200 (${gpu.model}).` };
    }
    if (modelLower.includes('h100')) {
      return { hardware: 'h100', exactMatch: true, reason: `Matched NVIDIA H100 (${gpu.model}).` };
    }
    if (modelLower.includes('l40')) {
      return { hardware: 'l40s', exactMatch: true, reason: `Matched NVIDIA L40S (${gpu.model}).` };
    }
    if (modelLower.includes('rtx pro 6000') || modelLower.includes('rtx 6000')) {
      const hardware =
        count >= 8
          ? 'rtx_pro_6000_8x'
          : count >= 4
            ? 'rtx_pro_6000_4x'
            : count >= 2
              ? 'rtx_pro_6000_2x'
              : 'rtx_pro_6000';
      return {
        hardware,
        exactMatch: true,
        reason: `Matched NVIDIA ${count}x RTX Pro 6000 (${gpu.model}).`,
        suggestedTpSize: count,
      };
    }
    if (modelLower.includes('rtx pro 5000')) {
      const hardware = count >= 4 ? 'rtx_pro_5000_4x' : 'rtx_pro_5000';
      return {
        hardware,
        exactMatch: true,
        reason: `Matched NVIDIA ${count}x RTX PRO 5000 (${gpu.model}).`,
        suggestedTpSize: count >= 4 ? 4 : 1,
      };
    }
    if (modelLower.includes('5090')) {
      const hardware = count >= 2 ? 'rtx_5090_2x' : 'rtx_5090';
      return {
        hardware,
        exactMatch: true,
        reason: `Matched NVIDIA ${count >= 2 ? '2x ' : ''}RTX 5090 (${gpu.model}).`,
        suggestedTpSize: count >= 2 ? 2 : 1,
      };
    }
    if (modelLower.includes('4090')) {
      const hardware = count >= 2 ? 'rtx_4090_2x' : 'rtx_4090';
      return {
        hardware,
        exactMatch: true,
        reason: `Matched NVIDIA ${count >= 2 ? '2x ' : ''}RTX 4090 (${gpu.model}).`,
        suggestedTpSize: count >= 2 ? 2 : 1,
      };
    }
    if (modelLower.includes('3090')) {
      if (count >= 2) {
        return {
          hardware: 'rtx_3090_2x',
          exactMatch: true,
          reason: `Matched NVIDIA 2x RTX 3090 (${gpu.model}).`,
          suggestedTpSize: 2,
        };
      }
      return {
        hardware: 'rtx_4090',
        exactMatch: false,
        reason: `Single ${gpu.model} (24 GB class) mapped closest to rtx_4090 profile.`,
        suggestedTpSize: 1,
      };
    }

    const fallbackHw =
      vram >= 80 ? 'h100' : vram >= 40 ? 'l40s' : vram >= 30 ? 'rtx_5090' : 'rtx_4090';
    return {
      hardware: fallbackHw,
      exactMatch: false,
      reason: `NVIDIA GPU "${gpu.model}" (${vram || 'unknown'} GB VRAM) mapped by VRAM tier to ${fallbackHw}.`,
      suggestedTpSize: count,
    };
  }

  if (vendor === 'AMD') {
    if (modelLower.includes('mi355')) {
      return { hardware: 'mi355x', exactMatch: true, reason: `Matched AMD Instinct MI355X (${gpu.model}).`, suggestedTpSize: count };
    }
    if (modelLower.includes('mi350')) {
      return { hardware: 'mi350x', exactMatch: true, reason: `Matched AMD Instinct MI350X (${gpu.model}).`, suggestedTpSize: count };
    }
    if (modelLower.includes('mi325')) {
      return { hardware: 'mi325x', exactMatch: true, reason: `Matched AMD Instinct MI325X (${gpu.model}).`, suggestedTpSize: count };
    }
    if (modelLower.includes('mi300')) {
      return { hardware: 'mi300x', exactMatch: true, reason: `Matched AMD Instinct MI300X (${gpu.model}).`, suggestedTpSize: count };
    }
    return {
      hardware: 'mi300x',
      exactMatch: false,
      reason: `Selected AMD ROCm profile mi300x for ${gpu.model || 'AMD ROCm GPU'}; adjust tensor-parallel size to ${count} GPU(s) if needed.`,
      suggestedTpSize: count,
    };
  }

  if (vendor === 'APPLE') {
    const hardware = vram >= 56 ? 'apple_64gb' : vram >= 28 ? 'apple_32gb' : 'apple_16gb';
    return {
      hardware,
      exactMatch: true,
      reason: `Matched Apple Silicon unified memory profile (${hardware}).`,
    };
  }

  if (vendor === 'INTEL') {
    if (modelLower.includes('b70')) {
      return { hardware: 'arc_pro_b70', exactMatch: true, reason: `Matched Intel Arc Pro B70 (${gpu.model}).` };
    }
    if (modelLower.includes('b60')) {
      return { hardware: 'arc_pro_b60', exactMatch: true, reason: `Matched Intel Arc Pro B60 (${gpu.model}).` };
    }
    if (modelLower.includes('xeon 6') || modelLower.includes('xeon6')) {
      return { hardware: 'xeon6', exactMatch: true, reason: `Matched Intel Xeon 6 (${gpu.model}).` };
    }
    return { hardware: 'xeon5', exactMatch: false, reason: `Mapped Intel device (${gpu.model}) to xeon5.` };
  }

  return {
    hardware: 'xeon6',
    exactMatch: false,
    reason: 'No GPU detected; selected CPU Xeon 6 profile (xeon6).',
  };
}

// ---------------------------------------------------------------------------
// In-Memory TTL Cache + Fetchers
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 10 * 60 * 1000;

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const recipeCache = new Map<string, CacheEntry<unknown>>();

export function clearVllmRecipesCache(): void {
  recipeCache.clear();
}

function getCachedValue<T>(key: string): T | undefined {
  const entry = recipeCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    recipeCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

function setCachedValue<T>(key: string, value: T): void {
  recipeCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

async function fetchRecipeJson<T>(url: string, timeoutMs = 8000): Promise<T> {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

  const res = await fetchWithSafeRedirects(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    throw new Error(`recipes.vllm.ai returned HTTP ${res.status} for ${url}`);
  }
  return (await readCappedJson(res)) as T;
}

/**
 * Fetches the full vLLM Recipes catalog (`models.json`).
 */
export async function fetchVllmRecipeCatalog(options?: {
  timeoutMs?: number;
  forceRefresh?: boolean;
}): Promise<VllmRecipeCatalogEntry[]> {
  const cacheKey = 'catalog';
  if (!options?.forceRefresh) {
    const cached = getCachedValue<VllmRecipeCatalogEntry[]>(cacheKey);
    if (cached) return cached;
  }
  const raw = await fetchRecipeJson<unknown>(
    `${VLLM_RECIPES_BASE_URL}/models.json`,
    options?.timeoutMs
  );
  const entries = Array.isArray(raw) ? (raw as VllmRecipeCatalogEntry[]) : [];
  setCachedValue(cacheKey, entries);
  return entries;
}

/**
 * Case-insensitive search across `hf_id`, `title`, and `provider`, prioritizing
 * exact and prefix matches.
 */
export function searchVllmRecipeCatalog(
  entries: VllmRecipeCatalogEntry[],
  query?: string,
  provider?: string,
  limit = 50
): VllmRecipeCatalogEntry[] {
  const q = (query || '').trim().toLowerCase();
  const prov = (provider || '').trim().toLowerCase();
  const cap = Math.max(1, Math.min(500, limit));

  const filtered = entries.filter((entry) => {
    if (prov && (entry.provider || '').toLowerCase() !== prov) {
      return false;
    }
    if (!q) return true;
    return (
      (entry.hf_id || '').toLowerCase().includes(q) ||
      (entry.title || '').toLowerCase().includes(q) ||
      (entry.provider || '').toLowerCase().includes(q)
    );
  });

  if (q) {
    filtered.sort((a, b) => {
      const aId = (a.hf_id || '').toLowerCase();
      const bId = (b.hf_id || '').toLowerCase();
      const aTitle = (a.title || '').toLowerCase();
      const bTitle = (b.title || '').toLowerCase();
      const aRepo = aId.split('/')[1] || aId;
      const bRepo = bId.split('/')[1] || bId;

      const score = (id: string, repo: string, title: string): number => {
        if (id === q || repo === q || title === q) return 0;
        if (id.startsWith(q) || repo.startsWith(q) || title.startsWith(q)) return 1;
        return 2;
      };
      const diff = score(aId, aRepo, aTitle) - score(bId, bRepo, bTitle);
      return diff !== 0 ? diff : aId.localeCompare(bId);
    });
  }

  return filtered.slice(0, cap);
}

/**
 * Fetches hardware profiles (`taxonomy.json`) and parallel strategies (`strategies.json`).
 */
export async function fetchVllmRecipeTaxonomy(options?: {
  timeoutMs?: number;
  forceRefresh?: boolean;
}): Promise<{
  hardwareProfiles: Record<string, VllmRecipeHardwareProfile>;
  strategies: Record<string, VllmRecipeStrategySpec>;
  modelHubs: Record<string, unknown>;
}> {
  const cacheKey = 'taxonomy';
  if (!options?.forceRefresh) {
    const cached = getCachedValue<{
      hardwareProfiles: Record<string, VllmRecipeHardwareProfile>;
      strategies: Record<string, VllmRecipeStrategySpec>;
      modelHubs: Record<string, unknown>;
    }>(cacheKey);
    if (cached) return cached;
  }

  const [taxRaw, stratRaw] = await Promise.all([
    fetchRecipeJson<Record<string, any>>(
      `${VLLM_RECIPES_BASE_URL}/taxonomy.json`,
      options?.timeoutMs
    ),
    fetchRecipeJson<Record<string, VllmRecipeStrategySpec>>(
      `${VLLM_RECIPES_BASE_URL}/strategies.json`,
      options?.timeoutMs
    ),
  ]);

  const hardwareProfiles: Record<string, VllmRecipeHardwareProfile> = {};
  const rawHw = (taxRaw?.hardware_profiles || {}) as Record<string, any>;
  for (const [id, hw] of Object.entries(rawHw)) {
    if (hw && typeof hw === 'object') {
      hardwareProfiles[id] = { id, ...hw };
    }
  }

  const strategies: Record<string, VllmRecipeStrategySpec> = {};
  if (stratRaw && typeof stratRaw === 'object') {
    for (const [key, spec] of Object.entries(stratRaw)) {
      if (spec && typeof spec === 'object') {
        strategies[key] = { ...spec, name: spec.name || key };
      }
    }
  }

  const result = {
    hardwareProfiles,
    strategies,
    modelHubs: (taxRaw?.model_hubs || {}) as Record<string, unknown>,
  };
  setCachedValue(cacheKey, result);
  return result;
}

/**
 * Fetches per-model metadata, variants, features, and supported hardware.
 */
export async function fetchVllmRecipeMetadata(
  hfId: string,
  options?: { timeoutMs?: number; forceRefresh?: boolean }
): Promise<VllmRecipeMetadata> {
  const validHfId = validateVllmRecipeHfId(hfId);
  const cacheKey = `meta:${validHfId}`;
  if (!options?.forceRefresh) {
    const cached = getCachedValue<VllmRecipeMetadata>(cacheKey);
    if (cached) return cached;
  }

  const url = buildVllmRecipeUrl(validHfId);
  const raw = await fetchRecipeJson<Record<string, any>>(url, options?.timeoutMs);

  const meta = (raw?.meta || {}) as Record<string, any>;
  const model = (raw?.model || {}) as Record<string, any>;
  const rawVariants = (raw?.variants || {}) as Record<string, any>;
  const rawFeatures = (raw?.features || {}) as Record<string, any>;
  const optInFeatures = Array.isArray(raw?.opt_in_features)
    ? raw.opt_in_features.map(String)
    : [];
  const optInSet = new Set(optInFeatures);

  const variants: Record<string, VllmRecipeVariant> = {};
  for (const [key, v] of Object.entries(rawVariants)) {
    if (v && typeof v === 'object') {
      variants[key] = { key, ...v };
    }
  }

  const features: Record<string, VllmRecipeFeatureSpec> = {};
  for (const [key, f] of Object.entries(rawFeatures)) {
    if (f && typeof f === 'object') {
      features[key] = {
        key,
        description: f.description,
        args: Array.isArray(f.args) ? f.args.map(String) : undefined,
        optIn: optInSet.has(key),
      };
    }
  }

  const verifiedHardware = (meta?.hardware || {}) as Record<string, string>;
  const byHwKeys = Object.keys(raw?.recommended_command?.by_hardware || {});
  const supportedHardware = Array.from(
    new Set([...byHwKeys, ...Object.keys(verifiedHardware)])
  );

  const normalized: VllmRecipeMetadata = {
    hf_id: raw?.hf_id || validHfId,
    title: meta?.title || validHfId.split('/')[1] || validHfId,
    provider: meta?.provider || validHfId.split('/')[0] || 'vllm',
    description: meta?.description || '',
    tasks: Array.isArray(meta?.tasks) ? meta.tasks.map(String) : ['text'],
    performanceHeadline: meta?.performance_headline,
    minVllmVersion: model?.min_vllm_version,
    architecture: model?.architecture,
    parameterCount: model?.parameter_count,
    activeParameters: model?.active_parameters,
    contextLength:
      typeof model?.context_length === 'number' ? model.context_length : undefined,
    verifiedHardware,
    supportedHardware,
    variants,
    features,
    optInFeatures,
    defaultCommand: raw?.recommended_command as VllmRecipeResolvedCommand | undefined,
    guide: typeof raw?.guide === 'string' ? raw.guide : undefined,
  };

  setCachedValue(cacheKey, normalized);
  return normalized;
}

/**
 * Resolves a concrete launch command configuration for a model + hardware/variant/strategy/features.
 * Handles both the flat query-parameter JSON response AND the nested `{ recommended_command }` default response.
 */
export async function resolveVllmRecipe(
  hfId: string,
  params?: VllmRecipeQueryParams,
  options?: { timeoutMs?: number }
): Promise<VllmRecipeResolvedCommand> {
  const validHfId = validateVllmRecipeHfId(hfId);
  const hasParams =
    params &&
    Boolean(
      params.hardware ||
        params.strategy ||
        params.variant ||
        params.preset ||
        params.hub ||
        (params.features && params.features.length > 0)
    );

  const url = buildVllmRecipeUrl(validHfId, hasParams ? params : undefined);
  const raw = await fetchRecipeJson<Record<string, any>>(url, options?.timeoutMs);

  // When fetched without query params, recipes.vllm.ai nests resolved fields under recommended_command
  const payload =
    raw && raw.recommended_command && typeof raw.recommended_command === 'object' && !raw.command && !raw.head_command
      ? { hf_id: raw.hf_id || validHfId, ...raw.recommended_command }
      : raw;

  return {
    ...(payload as VllmRecipeResolvedCommand),
    hf_id: payload?.hf_id || validHfId,
  };
}

/**
 * Converts a resolved `recipes.vllm.ai` command payload (plus optional model metadata)
 * into a persisted `VllmRecipeConfig` stored on an Eluvix `vllmNode` / upstream.
 */
export function toVllmRecipeConfig(
  resolved: VllmRecipeResolvedCommand,
  metadata?: VllmRecipeMetadata | null,
  overrides?: { applyToCompose?: boolean; extraArgs?: string[] }
): VllmRecipeConfig {
  const variantKey = resolved.variant || resolved.selection?.variant || 'default';
  const variantSpec = metadata?.variants?.[variantKey];
  const resolvedModelId = variantSpec?.model_id || resolved.hf_id;

  const argv = Array.isArray(resolved.argv)
    ? resolved.argv.map(String)
    : Array.isArray(resolved.head_argv)
      ? resolved.head_argv.map(String)
      : undefined;

  const features = Array.isArray(resolved.selection?.features)
    ? resolved.selection!.features.map(String)
    : undefined;

  const adjusted = Array.isArray(resolved.selection?.adjusted)
    ? resolved.selection!.adjusted
    : undefined;

  const vramMin =
    typeof variantSpec?.vram_minimum_gb === 'number'
      ? variantSpec.vram_minimum_gb
      : undefined;

  return {
    hfId: resolved.hf_id,
    hardware: resolved.hardware || resolved.selection?.hardware || 'h100',
    ...(resolved.strategy ? { strategy: resolved.strategy } : {}),
    ...(variantKey ? { variant: variantKey } : {}),
    ...(resolved.hub === 'modelscope' || resolved.hub === 'huggingface'
      ? { hub: resolved.hub }
      : {}),
    ...(features && features.length > 0 ? { features } : {}),
    ...(resolved.selection?.preset ? { preset: resolved.selection.preset } : {}),
    modelId: resolvedModelId,
    ...(resolved.command ? { command: resolved.command } : {}),
    ...(argv && argv.length > 0 ? { argv } : {}),
    ...(resolved.head_command ? { headCommand: resolved.head_command } : {}),
    ...(resolved.worker_command ? { workerCommand: resolved.worker_command } : {}),
    ...(resolved.docker_image ? { dockerImage: String(resolved.docker_image) } : {}),
    ...(resolved.docker_command ? { dockerCommand: resolved.docker_command } : {}),
    ...(Array.isArray(resolved.docker_argv) && resolved.docker_argv.length > 0
      ? { dockerArgv: resolved.docker_argv.map(String) }
      : {}),
    ...(resolved.env && Object.keys(resolved.env).length > 0
      ? { env: { ...resolved.env } }
      : {}),
    ...(resolved.deploy_type ? { deployType: resolved.deploy_type } : {}),
    ...(typeof resolved.node_count === 'number' ? { nodeCount: resolved.node_count } : {}),
    ...(typeof vramMin === 'number' ? { vramMinimumGb: vramMin } : {}),
    ...(typeof metadata?.contextLength === 'number'
      ? { contextLength: metadata.contextLength }
      : {}),
    ...(metadata?.tasks && metadata.tasks.length > 0 ? { tasks: [...metadata.tasks] } : {}),
    ...(variantSpec?.precision ? { precision: variantSpec.precision } : {}),
    ...(metadata?.minVllmVersion ? { minVllmVersion: metadata.minVllmVersion } : {}),
    applyToCompose: overrides?.applyToCompose !== false,
    ...(Array.isArray(overrides?.extraArgs) && overrides.extraArgs.length > 0
      ? { extraArgs: overrides.extraArgs.map((a) => sanitizeControlChars(a)) }
      : {}),
    ...(adjusted && adjusted.length > 0 ? { adjusted } : {}),
    ...(resolved.page_url ? { pageUrl: resolved.page_url } : {}),
    ...(resolved.markdown_url ? { markdownUrl: resolved.markdown_url } : {}),
    resolvedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Command, Shell Launch Script & Docker Compose Override Generators
// ---------------------------------------------------------------------------

function tokenizeCommandFallback(cmd: string): string[] {
  const cleaned = cmd.replace(/\\\r?\n/g, ' ').trim();
  if (!cleaned) return [];
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * L-16: allowlist for `vllm serve` flags a remote recipe may set.
 *
 * Recipe JSON comes from https://recipes.vllm.ai and its argv/command/
 * headCommand/dockerArgv/env used to flow straight into `docker compose`
 * command argv and shell launch scripts with only control-char stripping.
 * Any flag not on this list is dropped (with its value). Explicitly
 * excluded, even though they are real vLLM flags, because they hand a
 * remote recipe filesystem / code-execution / credential control:
 * --trust-remote-code, --api-key, --ssl-keyfile/--ssl-certfile/
 * --ssl-ca-certs, --download-dir, --load-format, --model-loader,
 * --kv-transfer-config (JSON connector config), --lora-modules,
 * --compilation-config, --uds, --root-path is also excluded.
 * --host/--port are stripped separately and set by the caller.
 */
export const VLLM_SERVE_BOOLEAN_FLAGS = new Set([
  'headless',
  'enforce-eager',
  'enable-prefix-caching',
  'enable-chunked-prefill',
  'disable-log-requests',
  'disable-log-stats',
  'enable-reasoning',
  'enable-lora',
  'enable-auto-tool-choice',
  'enable-prompt-adapter',
  'disable-logprobs',
]);

export const VLLM_SERVE_VALUE_FLAGS = new Set([
  'tensor-parallel-size',
  'pipeline-parallel-size',
  'data-parallel-size',
  'quantization',
  'dtype',
  'max-model-len',
  'max-num-seqs',
  'max-num-batched-tokens',
  'gpu-memory-utilization',
  'swap-space',
  'served-model-name',
  'tokenizer',
  'chat-template',
  'reasoning-parser',
  'nnodes',
  'node-rank',
  'master-addr',
  'master-port',
  'seed',
  'block-size',
  'num-gpu-blocks-override',
  'kv-cache-dtype',
  'cpu-offload-gb',
  'cpu-offload-params',
  'offload-backend',
  'offload-group-size',
  'offload-num-in-group',
  'offload-prefetch-step',
  'speculative-model',
  'num-speculative-tokens',
  'ngram-prompt-lookup-max',
  'guided-decoding-backend',
  'generation-config',
  'tokenizer-mode',
  'revision',
  'code-revision',
  'max-lora-rank',
  'max-loras',
  'max-cpu-lora-rank',
  'rope-scaling',
  'max-logprobs',
  'tool-call-parser',
]);

function isSafeVllmFlagValue(value: string): boolean {
  if (!value || value.startsWith('-')) return false;
  // Whole $VAR / ${VAR} placeholders (e.g. --master-addr $HEAD_IP in
  // multi-node recipes) are allowed: args are passed as argv, never
  // through a shell, so they cannot expand or inject a command.
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value) || /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return true;
  // Reject shell metacharacters and control/quote characters.
  if (/[;&|`$<>\n\r"'\\]/.test(value)) return false;
  return true;
}

/**
 * Keep only the model positional plus allowlisted flags (and their
 * values) from recipe-supplied tokens. Unknown flags, dangerous flags,
 * and extra positionals are dropped, not passed through.
 */
export function sanitizeVllmServeTokens(
  tokens: string[],
  options?: { allowModelPositional?: boolean }
): string[] {
  const allowModel = options?.allowModelPositional !== false;
  const out: string[] = [];
  let seenModel = !allowModel;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inlineValue = eq >= 0 ? tok.slice(eq + 1) : undefined;
      if (VLLM_SERVE_BOOLEAN_FLAGS.has(name)) {
        out.push(`--${name}`);
        continue;
      }
      if (VLLM_SERVE_VALUE_FLAGS.has(name)) {
        if (inlineValue !== undefined) {
          if (isSafeVllmFlagValue(inlineValue)) out.push(`--${name}=${inlineValue}`);
          continue;
        }
        const next = tokens[i + 1];
        if (next !== undefined && isSafeVllmFlagValue(next)) {
          out.push(`--${name}`, next);
          i += 1;
        }
        continue;
      }
      // Unknown / denied flag: drop it and its separate value, if any.
      const next = tokens[i + 1];
      if (next !== undefined && !next.startsWith('-')) i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue; // single-dash flags are not allowlisted
    if (!seenModel) {
      // The one positional is the model id (HF id or local name).
      if (/^[A-Za-z0-9._\-/:]+$/.test(tok) && !tok.includes('..')) {
        out.push(tok);
        seenModel = true;
      }
      continue;
    }
    // Extra positionals are dropped.
  }
  return out;
}

/**
 * Extracts sanitized `vllm serve` CLI tokens from a `VllmRecipeConfig`, setting/replacing
 * `--host` and `--port` cleanly without duplicate flags.
 */
export function extractVllmServeArgs(
  recipe: VllmRecipeConfig,
  options?: {
    port?: number;
    host?: string;
    keepVllmServePrefix?: boolean;
    offload?: VllmOffloadConfig;
    containerMode?: boolean;
  }
): string[] {
  const port = sanitizePositiveInt(options?.port, 8000, 1, 65535);
  const host = sanitizeSafeIdentifier(options?.host || '127.0.0.1', '127.0.0.1');

  let rawTokens: string[] = [];
  if (Array.isArray(recipe.argv) && recipe.argv.length > 0) {
    rawTokens = recipe.argv.map((t) => sanitizeControlChars(t)).filter(Boolean);
  } else if (typeof recipe.command === 'string' && recipe.command.trim()) {
    rawTokens = tokenizeCommandFallback(recipe.command).map(sanitizeControlChars).filter(Boolean);
  } else if (typeof recipe.headCommand === 'string' && recipe.headCommand.trim()) {
    rawTokens = tokenizeCommandFallback(recipe.headCommand).map(sanitizeControlChars).filter(Boolean);
  } else {
    rawTokens = [sanitizeControlChars(recipe.modelId || recipe.hfId)];
  }

  // Normalize leading `vllm serve`
  let body = [...rawTokens];
  if (body[0] === 'vllm' && body[1] === 'serve') {
    body = body.slice(2);
  } else if (body[0] === 'serve') {
    body = body.slice(1);
  }

  // Strip any existing --host / --port pairs so we don't emit duplicates
  const hostPortStripped: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const tok = body[i];
    if (tok === '--host' || tok === '--port') {
      i += 1; // skip value
      continue;
    }
    if (tok.startsWith('--host=') || tok.startsWith('--port=')) {
      continue;
    }
    // L14: recipe-controlled args must not load arbitrary code/config.
    if (/^--(trust-remote-code|api-key)(=|$)/.test(tok)) {
      // model positional is body[0]; flag forms are dropped with value
      if (!tok.includes('=')) i += 1;
      continue;
    }
    hostPortStripped.push(tok);
  }

  // L-16: allowlist the recipe-supplied flags (model positional + known
  // safe flags only). This runs before the trusted offload merge below,
  // so internally generated offload args are not filtered out.
  const filtered: string[] = sanitizeVllmServeTokens(hostPortStripped);

  if (Array.isArray(recipe.extraArgs)) {
    const extraTokens = recipe.extraArgs
      .map((extra) => sanitizeControlChars(extra).trim())
      .filter(Boolean);
    filtered.push(
      ...sanitizeVllmServeTokens(extraTokens, { allowModelPositional: false })
    );
  }

  const withOffload = isVllmOffloadActive(options?.offload)
    ? mergeVllmOffloadArgs(filtered, options?.offload, {
        containerMode: options?.containerMode,
      })
    : filtered;

  withOffload.push('--host', host, '--port', String(port));

  return options?.keepVllmServePrefix ? ['vllm', 'serve', ...withOffload] : withOffload;
}

/**
 * Returns the exact `command:` argv list for the container image (`vllm/vllm-openai`
 * has `vllm serve` as ENTRYPOINT, while some custom/Ascend images expect `vllm serve ...`).
 */
export function extractVllmContainerCommandArgs(
  recipe: VllmRecipeConfig,
  options?: { containerPort?: number; offload?: VllmOffloadConfig }
): string[] {
  const image = sanitizeDockerImageRef(recipe.dockerImage);
  let keepPrefix = !image.includes('vllm/vllm-openai');

  if (Array.isArray(recipe.dockerArgv) && recipe.dockerArgv.length > 0) {
    const imgIdx = recipe.dockerArgv.findIndex((tok) => tok === recipe.dockerImage || tok === image);
    if (imgIdx >= 0 && imgIdx + 1 < recipe.dockerArgv.length) {
      const after = recipe.dockerArgv.slice(imgIdx + 1);
      keepPrefix = after[0] === 'vllm' && after[1] === 'serve';
    }
  }

  return extractVllmServeArgs(recipe, {
    port: sanitizePositiveInt(options?.containerPort, 8000, 1, 65535),
    host: '0.0.0.0',
    keepVllmServePrefix: keepPrefix,
    offload: options?.offload,
    containerMode: true,
  });
}

function resolveEffectiveGpuVendor(
  recipe: VllmRecipeConfig,
  explicitVendor?: 'nvidia' | 'amd' | 'cpu'
): 'nvidia' | 'amd' | 'cpu' {
  if (explicitVendor) return explicitVendor;
  const img = (recipe.dockerImage || '').toLowerCase();
  const hw = (recipe.hardware || '').toLowerCase();
  if (img.includes('rocm') || /^mi\d/.test(hw)) return 'amd';
  if (hw === 'xeon5' || hw === 'xeon6') return 'cpu';
  return 'nvidia';
}

function formatShellEnvValue(rawVal: string): string {
  const clean = sanitizeControlChars(rawVal);
  if (clean === '$IFACE_NAME') return '"${IFACE_NAME:-eth0}"';
  if (clean === '$HEAD_IP') return '"${HEAD_IP:-127.0.0.1}"';
  return escapeShellArg(clean, '');
}

/**
 * Generates a hardened, shell-escaped `vllm-recipe.sh` launch script containing
 * bare-metal and hardened `docker run` commands for a recipe-configured `vllmNode`.
 */
export function generateVllmRecipeLaunchScript(
  nodeId: string,
  label: string,
  recipe: VllmRecipeConfig,
  options?: { port?: number; gpuVendor?: 'nvidia' | 'amd' | 'cpu'; offload?: VllmOffloadConfig }
): string {
  const safeId = sanitizeSafeIdentifier(nodeId || 'vllm-1', 'vllm-1');
  const safeLabel = sanitizeControlChars(label || 'vLLM Engine');
  const port = sanitizePositiveInt(options?.port, 8000, 1, 65535);
  const vendor = resolveEffectiveGpuVendor(recipe, options?.gpuVendor);
  const image = sanitizeDockerImageRef(
    recipe.dockerImage,
    vendor === 'amd' ? 'vllm/vllm-openai-rocm:latest' : 'vllm/vllm-openai:latest'
  );
  const offload = options?.offload;
  const serveArgs = extractVllmServeArgs(recipe, {
    port,
    host: '127.0.0.1',
    keepVllmServePrefix: true,
    offload,
  });
  const containerArgs = extractVllmContainerCommandArgs(recipe, {
    containerPort: 8000,
    offload,
  });

  const lines: string[] = [
    '#!/usr/bin/env bash',
    '# ==============================================================================',
    `# Eluvix — vLLM Recipe Launch Manifest (${safeLabel} [${safeId}])`,
    `# Source:   ${sanitizeControlChars(recipe.pageUrl || `${VLLM_RECIPES_BASE_URL}/${recipe.hfId}`)}`,
    `# Model:    ${sanitizeControlChars(recipe.modelId || recipe.hfId)} (variant: ${sanitizeControlChars(recipe.variant || 'default')})`,
    `# Hardware: ${sanitizeControlChars(recipe.hardware)} | Strategy: ${sanitizeControlChars(recipe.strategy || 'single_node_tp')}${recipe.vramMinimumGb ? ` | Min VRAM: ${recipe.vramMinimumGb} GB` : ''}`,
    '# ==============================================================================',
    'set -euo pipefail',
    '',
  ];

  if (recipe.adjusted && recipe.adjusted.length > 0) {
    lines.push('# Upstream recipes.vllm.ai adjustments:');
    for (const adj of recipe.adjusted) {
      lines.push(
        `#   - ${sanitizeControlChars(adj.param)}: requested ${sanitizeControlChars(adj.requested)}, using ${sanitizeControlChars(adj.used)} (${sanitizeControlChars(adj.reason)})`
      );
    }
    lines.push('');
  }

  const validEnvEntries = Object.entries(recipe.env || {})
    .map(([k, v]) => [sanitizeEnvVarName(k), String(v ?? '')] as const)
    .filter((pair): pair is [string, string] => pair[0] !== null);

  if (validEnvEntries.length > 0) {
    lines.push('# Recipe Environment Variables');
    for (const [k, v] of validEnvEntries) {
      lines.push(`export ${k}=${formatShellEnvValue(v)}`);
    }
    lines.push('');
  }

  const lmcacheActive = isLmCacheActive(offload);
  const nvramMountNeeded = needsNvramStorageMount(offload);
  const hostNvramPath = resolveOffloadHostNvramPath(offload);
  const containerNvramPath = resolveOffloadContainerNvramPath(offload);

  if (lmcacheActive) {
    const lmcacheYaml = generateLmCacheConfigYaml(offload, { containerMode: false })!;
    const cfgFilePath = sanitizeVllmConfigFilePath(
      offload?.kvOffload?.lmcache?.configFilePath,
      './lmcache_config.yaml'
    );
    lines.push('# HBM + NVRAM Offload (LMCache Config)');
    lines.push(`mkdir -p ${escapeShellArg(hostNvramPath, '/mnt/nvme/lmcache')}`);
    lines.push(`cat << 'EOF' > ${escapeShellArg(cfgFilePath, './lmcache_config.yaml')}`);
    lines.push(lmcacheYaml.trimEnd());
    lines.push('EOF');
    lines.push(`export LMCACHE_CONFIG_FILE=${escapeShellArg(cfgFilePath, './lmcache_config.yaml')}`);
    lines.push('');
  } else if (nvramMountNeeded) {
    lines.push('# HBM + NVRAM Offload Storage Directory');
    lines.push(`mkdir -p ${escapeShellArg(hostNvramPath, '/mnt/nvme/vllm-kv')}`);
    lines.push('');
  }

  if (recipe.deployType === 'multi_node' && (recipe.headCommand || recipe.workerCommand)) {
    lines.push('# --- Multi-Node Head Command ---');
    lines.push(`# ${sanitizeControlChars(recipe.headCommand || '').replace(/\n/g, '\n# ')}`);
    if (recipe.workerCommand) {
      lines.push('# --- Multi-Node Worker Command ---');
      lines.push(`# ${sanitizeControlChars(recipe.workerCommand).replace(/\n/g, '\n# ')}`);
    }
    lines.push('');
  }

  lines.push('# --- Option A: Direct Bare-Metal vLLM Serve ---');
  lines.push(serveArgs.map((a) => escapeShellArg(a, '')).join(' \\\n  '));
  lines.push('');

  lines.push('# --- Option B: Hardened Docker Container (named cache volume, unprivileged) ---');
  const dockerParts: string[] = [
    'docker run -d',
    `--name ${escapeShellArg(`eluvix-vllm-${safeId}`, 'eluvix-vllm')}`,
  ];
  if (vendor === 'nvidia') {
    dockerParts.push('--gpus all');
  } else if (vendor === 'amd') {
    dockerParts.push(
      '--device=/dev/kfd',
      '--device=/dev/dri',
      '--group-add video',
      '--security-opt seccomp=unconfined'
    );
  }
  dockerParts.push(
    '--ipc=host',
    `-p 127.0.0.1:${port}:8000`,
    '-v vllm_hf_cache:/root/.cache/huggingface'
  );
  if (recipe.hub === 'modelscope') {
    dockerParts.push('-v vllm_hf_cache:/root/.cache/modelscope');
  }
  if (nvramMountNeeded) {
    dockerParts.push(
      `-v ${escapeShellArg(`${hostNvramPath}:${containerNvramPath}`, '/mnt/nvme/vllm-kv:/var/cache/vllm-nvram')}`
    );
  }
  if (lmcacheActive) {
    const cfgFilePath = sanitizeVllmConfigFilePath(
      offload?.kvOffload?.lmcache?.configFilePath,
      './lmcache_config.yaml'
    );
    dockerParts.push(
      `-v ${escapeShellArg(`${cfgFilePath}:/config/lmcache_config.yaml:ro`, './lmcache_config.yaml:/config/lmcache_config.yaml:ro')}`,
      '-e LMCACHE_CONFIG_FILE=/config/lmcache_config.yaml'
    );
  }
  dockerParts.push('-e HF_TOKEN');
  for (const [k, v] of validEnvEntries) {
    dockerParts.push(`-e ${k}=${formatShellEnvValue(v)}`);
  }
  dockerParts.push(escapeShellArg(image, 'vllm/vllm-openai:latest'));
  for (const arg of containerArgs) {
    dockerParts.push(escapeShellArg(arg, ''));
  }

  lines.push(dockerParts.join(' \\\n  '));
  lines.push('');
  return lines.join('\n');
}

/**
 * Generates a Docker Compose override YAML for `services.vllm` that replaces
 * the local simulator build with the real hardware-tuned image and command from `recipes.vllm.ai`.
 */
export function generateVllmRecipeComposeOverrideYaml(
  recipe: VllmRecipeConfig,
  options?: { port?: number; gpuVendor?: 'nvidia' | 'amd' | 'cpu'; offload?: VllmOffloadConfig }
): string {
  const port = sanitizePositiveInt(options?.port, 8000, 1, 65535);
  const vendor = resolveEffectiveGpuVendor(recipe, options?.gpuVendor);
  const image = sanitizeDockerImageRef(
    recipe.dockerImage,
    vendor === 'amd' ? 'vllm/vllm-openai-rocm:latest' : 'vllm/vllm-openai:latest'
  );
  const offload = options?.offload;
  const commandArgs = extractVllmContainerCommandArgs(recipe, {
    containerPort: 8000,
    offload,
  });

  const envLines: string[] = [
    '      HF_TOKEN: "${HF_TOKEN:-}"',
  ];
  for (const [rawKey, rawVal] of Object.entries(recipe.env || {})) {
    const key = sanitizeEnvVarName(rawKey);
    if (!key) continue;
    const cleanVal = sanitizeControlChars(rawVal);
    const valExpr =
      cleanVal === '$IFACE_NAME'
        ? '${IFACE_NAME:-eth0}'
        : cleanVal === '$HEAD_IP'
          ? '${HEAD_IP:-127.0.0.1}'
          : cleanVal;
    envLines.push(`      ${key}: ${JSON.stringify(valExpr)}`);
  }

  const volumeLines = ['      - vllm_hf_cache:/root/.cache/huggingface'];
  if (recipe.hub === 'modelscope') {
    volumeLines.push('      - vllm_hf_cache:/root/.cache/modelscope');
  }
  if (needsNvramStorageMount(offload)) {
    const hostNvramPath = resolveOffloadHostNvramPath(offload);
    const containerNvramPath = resolveOffloadContainerNvramPath(offload);
    volumeLines.push(`      - ${JSON.stringify(`${hostNvramPath}:${containerNvramPath}`)}`);
  }
  if (isLmCacheActive(offload)) {
    volumeLines.push('      - ./docker/runtime-config/lmcache_config.yaml:/config/lmcache_config.yaml:ro');
    envLines.push('      LMCACHE_CONFIG_FILE: "/config/lmcache_config.yaml"');
  }

  const lines: string[] = [
    `# Auto-generated by Eluvix vLLM Recipes (${sanitizeControlChars(recipe.hfId)} · ${sanitizeControlChars(recipe.hardware)})`,
    'services:',
    '  vllm:',
    '    build: !reset null',
    `    image: ${JSON.stringify(image)}`,
    '    ipc: host',
    '    ports: !override',
    `      - "127.0.0.1:\${VLLM_PORT:-${port}}:8000"`,
    '    volumes:',
    ...volumeLines,
    '    environment:',
    ...envLines,
    '    command:',
    ...commandArgs.map((arg) => `      - ${JSON.stringify(arg)}`),
    '    healthcheck:',
    '      test: ["CMD", "python3", "-c", "import urllib.request; urllib.request.urlopen(\'http://127.0.0.1:8000/health\')"]',
    '      interval: 15s',
    '      timeout: 5s',
    '      retries: 20',
    '      start_period: 60s',
  ];

  if (vendor === 'nvidia') {
    lines.push(
      '    deploy:',
      '      resources:',
      '        reservations:',
      '          devices:',
      '            - driver: nvidia',
      '              count: all',
      '              capabilities: [gpu]'
    );
  } else if (vendor === 'amd') {
    lines.push(
      '    devices:',
      '      - /dev/kfd:/dev/kfd',
      '      - /dev/dri:/dev/dri',
      '    group_add:',
      '      - video',
      '    security_opt:',
      '      - seccomp:unconfined'
    );
  }

  return `${lines.join('\n')}\n`;
}
