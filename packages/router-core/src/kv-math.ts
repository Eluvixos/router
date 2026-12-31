/**
 * Roofline model arithmetic intensity and KV-cache network transfer physics.
 * Based on research from Disaggregated LLM Serving over RDMA / RoCEv2 fabrics.
 */

export interface ModelKvProfile {
  name: string;
  architecture: 'GQA' | 'MLA' | 'MHA' | 'LASTKV_1L';
  layers: number;
  kvHeads?: number;
  headDim?: number;
  // MLA-specific parameters (DeepSeek-V3 / R1)
  latentDim?: number;      // d_c (e.g. 512)
  ropeKeyDim?: number;     // d_R (e.g. 64)
  // LastKV (Zefan-Cai/LastKV) 1L donor retention parameters
  donorLayers?: number;           // e.g. 1 retained global KV donor layer (sliding_1c)
  fullAttentionLayers?: number;   // e.g. 10 full-attention layers in baseline hybrid/GQA
  fullKvWindowTokens?: number;    // e.g. 2048 trailing local full-KV window
  hiddenDim: number;
}

export const MODEL_KV_PROFILES: Record<string, ModelKvProfile> = {
  'llama-3.1-8b': {
    name: 'Llama-3.1-8B-Instruct',
    architecture: 'GQA',
    layers: 32,
    kvHeads: 8,
    headDim: 128,
    hiddenDim: 4096
  },
  'llama-3.3-70b': {
    name: 'Llama-3.3-70B-Instruct',
    architecture: 'GQA',
    layers: 80,
    kvHeads: 8,
    headDim: 128,
    hiddenDim: 8192
  },
  'qwen-2.5-72b': {
    name: 'Qwen-2.5-72B-Instruct',
    architecture: 'GQA',
    layers: 80,
    kvHeads: 8,
    headDim: 128,
    hiddenDim: 8192
  },
  'deepseek-v3': {
    name: 'DeepSeek-V3 / R1 (671B MoE)',
    architecture: 'MLA',
    layers: 61,
    latentDim: 512,
    ropeKeyDim: 64,
    hiddenDim: 7168
  },
  'llama-3.1-405b': {
    name: 'Llama-3.1-405B-Instruct',
    architecture: 'GQA',
    layers: 126,
    kvHeads: 8,
    headDim: 128,
    hiddenDim: 16384
  },
  'lastkv-qwen4-preview': {
    name: 'LastKV-Qwen4-Preview (10L->1L)',
    architecture: 'LASTKV_1L',
    layers: 40,
    kvHeads: 4,
    headDim: 128,
    donorLayers: 1,
    fullAttentionLayers: 10,
    fullKvWindowTokens: 2048,
    hiddenDim: 5120
  }
};

export type KvCacheDtype = 'fp8_e4m3' | 'fp8' | 'bf16' | 'fp16' | 'nvfp4' | 'mxfp4';

export interface KvFootprintEstimate {
  modelKey: string;
  modelName: string;
  architecture: 'GQA' | 'MLA' | 'MHA' | 'LASTKV_1L';
  dtype: KvCacheDtype;
  bytesPerElement: number;
  bytesPerToken: number;
  kibPerToken: number;
  promptTokens: number;
  totalBytes: number;
  totalMiB: number;
  totalMB: number;
  mlaCompressionRatio?: number;
  lastKvCompressionRatio?: number;
}

export interface EstimateKvCacheOptions {
  modelArch?: string;
  kvPrecision?: KvCacheDtype;
  tokens?: number;
  lastKvEnabled?: boolean;
  fullKvWindowTokens?: number;
}

/**
 * Calculates exact KV-cache footprint per token and total prompt size.
 *
 * For GQA: 2 * L * H_kv * D_h * B_elem
 *   E.g., Llama-3.3-70B FP8: 2 * 80 * 8 * 128 * 1 = 163,840 bytes = 160 KiB/token
 *
 * For MLA (DeepSeek-V3/R1): L * (d_c + d_R) * B_elem
 *   E.g., DeepSeek-V3 FP8: 61 * (512 + 64) * 1 = 35,136 bytes = ~34.3 KiB/token (4.66x smaller!)
 */
export function estimateKvCacheFootprint(
  modelIdentifierOrOptions: string | EstimateKvCacheOptions,
  promptTokensArg?: number,
  dtypeArg: KvCacheDtype = 'fp8_e4m3'
): KvFootprintEstimate {
  let modelIdentifier = 'llama-3.3-70b';
  let promptTokens = 2048;
  let dtype = dtypeArg;
  let lastKvOptIn = false;
  let customFullWindow: number | undefined;

  if (typeof modelIdentifierOrOptions === 'object' && modelIdentifierOrOptions !== null) {
    modelIdentifier = modelIdentifierOrOptions.modelArch || 'llama-3.3-70b';
    promptTokens = modelIdentifierOrOptions.tokens ?? 2048;
    dtype = modelIdentifierOrOptions.kvPrecision || dtypeArg;
    lastKvOptIn = Boolean(modelIdentifierOrOptions.lastKvEnabled);
    customFullWindow = modelIdentifierOrOptions.fullKvWindowTokens;
  } else if (typeof modelIdentifierOrOptions === 'string') {
    modelIdentifier = modelIdentifierOrOptions;
    promptTokens = promptTokensArg ?? 2048;
  }

  const normalized = (modelIdentifier || '').toLowerCase();
  let profile = MODEL_KV_PROFILES['llama-3.3-70b'];

  if (normalized.includes('lastkv')) {
    profile = MODEL_KV_PROFILES['lastkv-qwen4-preview'];
  } else if (normalized.includes('deepseek') || normalized.includes('r1') || normalized.includes('mla')) {
    profile = MODEL_KV_PROFILES['deepseek-v3'];
  } else {
    // Size-aware selection: the old if-chain fell through to the qwen
    // 72B profile for any qwen name, so qwen2.5-7b got an 80-layer profile
    // for a 28-layer model (~2.9x footprint inflation). An explicit
    // parameter count in the name now picks the closest profile in log
    // space; a qwen name with no size still defaults to the 72B profile.
    const sizeMatch = normalized.match(/(\d+(?:\.\d+)?)b(?![a-z0-9])/);
    const sizeB = sizeMatch ? parseFloat(sizeMatch[1]) : null;
    if (sizeB !== null) {
      const candidates: Array<[number, ModelKvProfile]> = [
        [8, MODEL_KV_PROFILES['llama-3.1-8b']],
        [70, MODEL_KV_PROFILES['llama-3.3-70b']],
        [72, MODEL_KV_PROFILES['qwen-2.5-72b']],
        [405, MODEL_KV_PROFILES['llama-3.1-405b']],
      ];
      let best = candidates[0];
      let bestDist = Infinity;
      for (const c of candidates) {
        const d = Math.abs(Math.log(sizeB) - Math.log(c[0]));
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      profile = best[1];
    } else if (normalized.includes('qwen')) {
      profile = MODEL_KV_PROFILES['qwen-2.5-72b'];
    }
  }

  const is16Bit = dtype === 'bf16' || dtype === 'fp16';
  const bytesPerElement = is16Bit
    ? 2
    : dtype === 'nvfp4'
    ? 0.5625 // 4.50 bits/element (16 x E2M1 + 1 x E4M3 scale)
    : dtype === 'mxfp4'
    ? 0.53125 // 4.25 bits/element (32 x E2M1 + 1 x E8M0 scale)
    : 1;

  const useLastKv = profile.architecture === 'LASTKV_1L' || lastKvOptIn;
  let bytesPerToken = 0;
  let totalBytes = 0;
  let lastKvCompressionRatio: number | undefined;

  if (profile.architecture === 'MLA' && !lastKvOptIn) {
    const totalLatentElements = (profile.latentDim || 512) + (profile.ropeKeyDim || 64);
    bytesPerToken = profile.layers * totalLatentElements * bytesPerElement;
    totalBytes = promptTokens * bytesPerToken;
  } else if (useLastKv) {
    const fullLayers = profile.fullAttentionLayers || profile.layers;
    const donorLayers = Math.max(1, profile.donorLayers || 1);
    const windowTokens = Math.max(0, customFullWindow ?? profile.fullKvWindowTokens ?? 2048);
    const perLayerTokenBytes = 2 * (profile.kvHeads || 4) * (profile.headDim || 128) * bytesPerElement;
    const fullTokenBytes = fullLayers * perLayerTokenBytes;
    const donorTokenBytes = donorLayers * perLayerTokenBytes;
    const hotTokens = Math.min(promptTokens, windowTokens);
    const coldDonorTokens = Math.max(0, promptTokens - hotTokens);
    totalBytes = (hotTokens * fullTokenBytes) + (coldDonorTokens * donorTokenBytes);
    bytesPerToken = promptTokens > 0 ? totalBytes / promptTokens : donorTokenBytes;
    const uncompBytes = Math.max(1, promptTokens * fullTokenBytes);
    lastKvCompressionRatio = Number((uncompBytes / Math.max(1, totalBytes)).toFixed(2));
  } else {
    bytesPerToken = 2 * profile.layers * (profile.kvHeads || 8) * (profile.headDim || 128) * bytesPerElement;
    totalBytes = promptTokens * bytesPerToken;
  }

  const kibPerToken = bytesPerToken / 1024;
  const totalMiB = totalBytes / (1024 * 1024);
  const totalMB = totalBytes / 1000000;

  // MLA compression ratio vs GQA-8 80-layer standard (160 KiB/tok)
  let mlaCompressionRatio = 1.0;
  if (profile.architecture === 'MLA') {
    mlaCompressionRatio = Number(((160 * bytesPerElement) / Math.max(1, kibPerToken)).toFixed(2));
  }

  return {
    modelKey: profile.name,
    modelName: profile.name,
    architecture: useLastKv ? 'LASTKV_1L' : profile.architecture,
    dtype,
    bytesPerElement,
    bytesPerToken: Number(bytesPerToken.toFixed(2)),
    kibPerToken: Number(kibPerToken.toFixed(2)),
    promptTokens,
    totalBytes: Math.round(totalBytes),
    totalMiB: Number(totalMiB.toFixed(2)),
    totalMB: Number(totalMB.toFixed(2)),
    mlaCompressionRatio,
    ...(lastKvCompressionRatio !== undefined ? { lastKvCompressionRatio } : {})
  };
}

export interface NetworkFabricConfig {
  name: string;
  goodputGbps: number;
  goodputGBps: number;
  isRdma: boolean;
}

export const NETWORK_FABRICS: Record<string, NetworkFabricConfig> = {
  '100g-tcp': { name: '100GbE TCP/IP (No RDMA)', goodputGbps: 68, goodputGBps: 8.5, isRdma: false },
  '200g-roce': { name: '200GbE RoCEv2 (ConnectX-6 Dx)', goodputGbps: 180, goodputGBps: 22.5, isRdma: true },
  '400g-roce': { name: '400GbE RoCEv2 / NDR400 IB (ConnectX-7)', goodputGbps: 376, goodputGBps: 47.0, isRdma: true },
  '800g-roce': { name: '800GbE RoCEv2 / XDR800 IB (ConnectX-8)', goodputGbps: 752, goodputGBps: 94.0, isRdma: true }
};

export interface RdmaSimulationResult {
  footprint: KvFootprintEstimate;
  fabric: NetworkFabricConfig;
  arithmeticIntensityFlopsPerByte: number;
  h100RooflineRidgeFlopsPerByte: number;
  isComputeBoundPrefill: boolean;
  prefillComputeMsEstimate: number;
  rawWireTransferMs: number;
  pipelinedExposedTransferMs: number;
  colocatedP99ItlStallMs: number;
  disaggregatedP99ItlMs: number;
  slaTargetItlMs: number;
  meetsItlSlaColocated: boolean;
  meetsItlSlaDisaggregated: boolean;
  overlapPercentage: number;
  exposedLatencyMs: number;
  totalKvCacheMebibytes: number;
}

export interface SimulateDisaggregatedRdmaOptions {
  modelArch?: string;
  kvPrecision?: KvCacheDtype;
  fabricBandwidthGbps?: number;
  contextTokens?: number;
  gpuType?: 'b200-sxm6' | 'h100-sxm5' | 'a100-sxm4' | 'rtx-4090';
}

export function estimateRawNetworkTransferMs(totalBytes: number, bandwidthGbps: number): number {
  const wireBps = (bandwidthGbps * 1e9) / 8;
  return Number(((totalBytes / wireBps) * 1000).toFixed(2));
}

export function calculateRooflineRidgePoint(
  gpu: 'b200-sxm6' | 'h100-sxm5' | 'a100-sxm4' | 'rtx-4090' = 'h100-sxm5',
  precision: 'nvfp4' | 'mxfp4' | 'fp8' | 'fp16' | 'bf16' = 'fp8'
): { peakTflops: number; memoryBandwidthTBps: number; ridgePointFlopsPerByte: number } {
  let peakTflops = 989.4;
  let memoryBandwidthTBps = 3.35;

  if (gpu === 'b200-sxm6') {
    peakTflops =
      precision === 'nvfp4' || precision === 'mxfp4'
        ? 20000.0 // 20 PFLOPS dense on SM100 tcgen05.mma.kind::mxf4nvf4
        : precision === 'fp8'
        ? 9000.0
        : 4500.0;
    memoryBandwidthTBps = 8.0;
  } else if (gpu === 'h100-sxm5') {
    peakTflops = precision === 'fp8' || precision === 'nvfp4' || precision === 'mxfp4' ? 989.4 : 494.7;
    memoryBandwidthTBps = 3.35;
  } else if (gpu === 'a100-sxm4') {
    peakTflops = 312.0;
    memoryBandwidthTBps = 2.0;
  } else if (gpu === 'rtx-4090') {
    peakTflops = precision === 'fp8' || precision === 'nvfp4' || precision === 'mxfp4' ? 330.0 : 165.0;
    memoryBandwidthTBps = 1.008;
  }

  const ridgePointFlopsPerByte = Number(((peakTflops * 1e12) / (memoryBandwidthTBps * 1e12)).toFixed(1));
  return { peakTflops, memoryBandwidthTBps, ridgePointFlopsPerByte };
}

/**
 * Simulates layer-pipelined GPUDirect RDMA transfer times vs. co-located
 * chunked prefill head-of-line stalls.
 */
export function simulateDisaggregatedRdma(
  modelKeyOrOptions: string | SimulateDisaggregatedRdmaOptions,
  promptTokensArg?: number,
  fabricKeyArg = '400g-roce',
  chunkedPrefillTokens = 2048,
  dtypeArg: KvCacheDtype = 'fp8_e4m3'
): RdmaSimulationResult {
  let modelKey = 'llama-3.3-70b';
  let promptTokens = promptTokensArg ?? 2048;
  let fabricKey = fabricKeyArg;
  let dtype = dtypeArg;

  let gpuType: 'b200-sxm6' | 'h100-sxm5' | 'a100-sxm4' | 'rtx-4090' = 'h100-sxm5';

  if (typeof modelKeyOrOptions === 'object' && modelKeyOrOptions !== null) {
    modelKey = modelKeyOrOptions.modelArch || 'llama-3.3-70b';
    promptTokens = modelKeyOrOptions.contextTokens ?? 2048;
    dtype = modelKeyOrOptions.kvPrecision || 'fp8_e4m3';
    if (modelKeyOrOptions.gpuType) {
      gpuType = modelKeyOrOptions.gpuType;
    }
    if (modelKeyOrOptions.fabricBandwidthGbps) {
      if (modelKeyOrOptions.fabricBandwidthGbps >= 800) fabricKey = '800g-roce';
      else if (modelKeyOrOptions.fabricBandwidthGbps >= 400) fabricKey = '400g-roce';
      else if (modelKeyOrOptions.fabricBandwidthGbps >= 200) fabricKey = '200g-roce';
      else fabricKey = '100g-tcp';
    }
  } else if (typeof modelKeyOrOptions === 'string') {
    modelKey = modelKeyOrOptions;
  }

  const footprint = estimateKvCacheFootprint(modelKey, promptTokens, dtype);
  const fabric = NETWORK_FABRICS[fabricKey] || NETWORK_FABRICS['400g-roce'];

  // Roofline ridge point calculated for the target GPU architecture and precision:
  const rooflinePrecision: 'nvfp4' | 'mxfp4' | 'fp8' | 'fp16' | 'bf16' =
    dtype === 'nvfp4'
      ? 'nvfp4'
      : dtype === 'mxfp4'
      ? 'mxfp4'
      : dtype.startsWith('fp8')
      ? 'fp8'
      : dtype === 'bf16'
      ? 'bf16'
      : 'fp16';
  const roofline = calculateRooflineRidgePoint(gpuType, rooflinePrecision);
  const h100RooflineRidgeFlopsPerByte = roofline.ridgePointFlopsPerByte;
  const matchedProfile = Object.values(MODEL_KV_PROFILES).find(p => p.name === footprint.modelName) || MODEL_KV_PROFILES['llama-3.3-70b'];
  const hiddenDim = matchedProfile.hiddenDim || 8192;
  const layers = matchedProfile.layers || 80;
  const bytesPerElement = footprint.bytesPerElement || 2;
  const arithmeticIntensityFlopsPerByte =
    (2 * promptTokens) / (bytesPerElement * (1 + (2 * promptTokens) / hiddenDim));
  const isComputeBoundPrefill = arithmeticIntensityFlopsPerByte > h100RooflineRidgeFlopsPerByte;

  // Compute time estimate on 4x H100 (TP=4): ~35-45 TFLOPS achieved per GPU on prefill
  // Empirical estimate: ~35-40 microseconds per token on 70B FP8 TP4
  const prefillComputeMsEstimate = Math.max(12, Number(((promptTokens * 0.038)).toFixed(1)));

  // Raw wire transfer time: totalBytes / (goodputGBps * 1e9)
  const rawWireTransferMs = Number(((footprint.totalBytes / (fabric.goodputGBps * 1e9)) * 1000).toFixed(1));

  // Layer-by-layer pipelined overlap (NIXL / Mooncake):
  // (L - 1) / L of the transfer is overlapped with layer computation; only the final layer
  // transfer is exposed, plus RDMA verb setup (< 1-2 ms).
  let pipelinedExposedTransferMs = 1.5;
  if (!fabric.isRdma) {
    // TCP CPU bounce cannot pipeline without host memory stall
    pipelinedExposedTransferMs = Number((rawWireTransferMs * 0.45).toFixed(1));
  } else {
    const rdmaSyncOverheadMs = rawWireTransferMs < 5 ? 0.2 : 0.5;
    pipelinedExposedTransferMs = Number(Math.max(0.1, (rawWireTransferMs * (1 / layers)) + rdmaSyncOverheadMs).toFixed(1));
  }

  const exposedLatencyMs = pipelinedExposedTransferMs;
  const overlapPercentage = Number((Math.min(99.4, Math.max(0.0, ((rawWireTransferMs - pipelinedExposedTransferMs) / Math.max(1, rawWireTransferMs)) * 100))).toFixed(1));
  const totalKvCacheMebibytes = footprint.totalMiB;

  // Co-located chunked prefill ITL stall:
  // When a chunked prefill (e.g. 2048 tokens) is scheduled alongside decode batches,
  // the SMs execute a prefill GEMM chunk, stretching the step from ~18ms to ~85-130ms.
  const chunkFactor = Math.min(promptTokens, chunkedPrefillTokens);
  const colocatedP99ItlStallMs = Number((18 + (chunkFactor * 0.048)).toFixed(1));

  // Disaggregated ITL:
  // Pure GEMV decode step without SM prefill contention. Step latency is bounded
  // by HBM bandwidth reading active weights and KV cache, scaling smoothly with context size.
  const disaggregatedP99ItlMs = Number((18.2 + (footprint.totalMiB * 0.0015)).toFixed(1));

  const slaTargetItlMs = 30.0;
  return {
    footprint,
    fabric,
    arithmeticIntensityFlopsPerByte: Number(arithmeticIntensityFlopsPerByte.toFixed(1)),
    h100RooflineRidgeFlopsPerByte,
    isComputeBoundPrefill,
    prefillComputeMsEstimate,
    rawWireTransferMs,
    pipelinedExposedTransferMs,
    colocatedP99ItlStallMs,
    disaggregatedP99ItlMs,
    slaTargetItlMs,
    meetsItlSlaColocated: colocatedP99ItlStallMs <= slaTargetItlMs,
    meetsItlSlaDisaggregated: disaggregatedP99ItlMs <= slaTargetItlMs,
    overlapPercentage,
    exposedLatencyMs,
    totalKvCacheMebibytes
  };
}
