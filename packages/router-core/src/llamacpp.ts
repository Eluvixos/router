/**
 * Browser-safe `llama.cpp` (`llama-server`) configuration & launch generator (`@eluvixos/router-core/llamacpp`).
 *
 * Supports local GGUF inference servers with continuous batching, parallel slots (`-np`),
 * Flash Attention (`-fa`), quantized KV caches (`--cache-type-k`/`--cache-type-v`),
 * speculative draft decoding (`-md`), multi-GPU split modes, and NUMA pinning.
 *
 * IMPORTANT: Keep ZERO `node:*` imports so Next.js client compiler and editor nodes
 * can import `@eluvixos/router-core/llamacpp` safely.
 */

import { escapeShellArg, sanitizePositiveInt } from './shell-utils.js';

export interface LlamaCppConfig {
  modelPath?: string;
  ctxSize?: number;
  nGpuLayers?: number;
  parallelSlots?: number;
  flashAttn?: boolean;
  cacheTypeK?: 'f16' | 'q8_0' | 'q4_0';
  cacheTypeV?: 'f16' | 'q8_0' | 'q4_0';
  continuousBatching?: boolean;
  speculativeDraftModel?: string;
  splitMode?: 'none' | 'layer' | 'row';
  numaStrategy?: 'distribute' | 'isolate' | 'numactl';
}

const VALID_KV_TYPES = new Set(['f16', 'q8_0', 'q4_0']);
const VALID_SPLIT_MODES = new Set(['none', 'layer', 'row']);
const VALID_NUMA = new Set(['distribute', 'isolate', 'numactl']);

/**
 * Extracts listening port from an endpoint URL, falling back to `defaultPort` (8081).
 */
export function parseLlamaCppPort(endpoint?: string, defaultPort = 8081): number {
  if (!endpoint) return defaultPort;
  try {
    const parsed = new URL(endpoint);
    if (parsed.port) {
      return sanitizePositiveInt(parsed.port, defaultPort, 1, 65535);
    }
  } catch {
    const m = /:(\d{2,5})(?:\/|$)/.exec(endpoint);
    if (m?.[1]) {
      return sanitizePositiveInt(m[1], defaultPort, 1, 65535);
    }
  }
  return defaultPort;
}

/**
 * Builds sanitized CLI argument tokens for `llama-server`.
 */
export function buildLlamaServerArgs(config: LlamaCppConfig = {}, port = 8081): string[] {
  const safePort = sanitizePositiveInt(port, 8081, 1, 65535);
  const args: string[] = ['--host', '127.0.0.1', '--port', String(safePort)];

  if (config.modelPath && config.modelPath.trim()) {
    args.push('-m', config.modelPath.trim());
  }

  const ctxSize = sanitizePositiveInt(config.ctxSize, 8192, 512, 2_097_152);
  args.push('-c', String(ctxSize));

  if (config.nGpuLayers !== undefined && config.nGpuLayers !== null && Number.isFinite(Number(config.nGpuLayers))) {
    const ngl = Math.max(-1, Math.min(999, Math.floor(Number(config.nGpuLayers))));
    args.push('-ngl', String(ngl));
  }

  const slots = sanitizePositiveInt(config.parallelSlots, 4, 1, 128);
  args.push('-np', String(slots));

  if (config.flashAttn !== false) {
    args.push('-fa', 'on');
  }

  if (config.cacheTypeK && VALID_KV_TYPES.has(config.cacheTypeK)) {
    args.push('--cache-type-k', config.cacheTypeK);
  }
  if (config.cacheTypeV && VALID_KV_TYPES.has(config.cacheTypeV)) {
    args.push('--cache-type-v', config.cacheTypeV);
  }

  if (config.continuousBatching !== false) {
    args.push('-cb');
  }

  if (config.speculativeDraftModel && config.speculativeDraftModel.trim()) {
    args.push('-md', config.speculativeDraftModel.trim());
  }

  if (config.splitMode && VALID_SPLIT_MODES.has(config.splitMode)) {
    args.push('--split-mode', config.splitMode);
  }

  if (config.numaStrategy && VALID_NUMA.has(config.numaStrategy)) {
    args.push('--numa', config.numaStrategy);
  }

  return args;
}

/**
 * Renders a shell-safe launch snippet for `llama-server` configured by a `LlamaCppNode`.
 */
export function generateLlamaCppLaunchScript(
  upstreamId: string,
  endpoint: string,
  config: LlamaCppConfig = {}
): string {
  const port = parseLlamaCppPort(endpoint, 8081);
  const args = buildLlamaServerArgs(config, port);
  const safeId = (upstreamId || 'llamacpp-1').replace(/[^a-zA-Z0-9_.:-]/g, '_');
  const escapedArgs = args.map((token) =>
    /^[a-zA-Z0-9_./:-]+$/.test(token) ? token : escapeShellArg(token)
  );
  return [
    `# Eluvix llama.cpp server (${safeId})`,
    `llama-server ${escapedArgs.join(' ')}`,
  ].join('\n');
}
