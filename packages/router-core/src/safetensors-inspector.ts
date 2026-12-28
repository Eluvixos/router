/**
 * Server-only Zero-VRAM `.safetensors` Header Inspector (`@eluvixos/router-core/safetensors-inspector`).
 *
 * Reads ONLY the 8-byte length prefix + JSON metadata header of local `.safetensors`
 * shards (`fs.openSync` / `fs.readSync`, zero tensor payload bytes read) plus `config.json`
 * to measure true per-dtype and per-component memory footprints (`routed_experts`,
 * `ple_ngram`, `attn_shared_norms`, `embed_lm_head`, `vision`, `mtp_draft`) and recommend
 * selective `--cpu-offload-params` + ARM64 `64K` `block_size` flags.
 *
 * IMPORTANT: Uses `node:*` — server-only; never import into browser bundles.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SafetensorsCheckpointInspection {
  checkpointDir: string;
  shardCount: number;
  modelType?: string;
  quantizationConfig?: Record<string, any> | null;
  modulesToNotConvertCount: number;
  totalBytes: number;
  totalGiB: number;
  byDtypeGiB: Record<string, number>;
  byComponentGiB: Record<string, number>;
  recommendedOffload: {
    needed: boolean;
    availableVramGb?: number;
    offloadParams: string[];
    estimatedHbmAfterOffloadGiB: number;
    estimatedCpuOffloadGiB: number;
    recommendedBlockSize: 16 | 64;
    reason: string;
  };
}

const MAX_HEADER_BYTES = 64 * 1024 * 1024; // 64 MiB defensive header limit
const DENIED_SYSTEM_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/boot'];

function validateSafeCheckpointPath(rawDir: string): string {
  if (!rawDir || typeof rawDir !== 'string' || !rawDir.trim() || rawDir.includes('\0')) {
    throw new Error('checkpointDir must be a non-empty valid filesystem path.');
  }
  const abs = path.resolve(/*turbopackIgnore: true*/ rawDir.trim());
  if (!fs.existsSync(/*turbopackIgnore: true*/ abs)) {
    throw new Error(`Checkpoint directory does not exist: ${abs}`);
  }
  const real = fs.realpathSync(/*turbopackIgnore: true*/ abs);
  const stat = fs.statSync(/*turbopackIgnore: true*/ real);
  if (!stat.isDirectory()) {
    throw new Error(`Checkpoint path must be a directory: ${real}`);
  }
  for (const denied of DENIED_SYSTEM_PREFIXES) {
    if (real === denied || real.startsWith(denied + path.sep)) {
      throw new Error(`Refusing checkpoint inspection inside protected system path: ${real}`);
    }
  }
  const allowedRootsRaw = process.env.ELUVIX_CHECKPOINT_ROOTS;
  if (allowedRootsRaw && allowedRootsRaw.trim()) {
    const roots = allowedRootsRaw
      .split(':')
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        try {
          return fs.realpathSync(/*turbopackIgnore: true*/ path.resolve(r));
        } catch {
          return path.resolve(r);
        }
      });
    const insideAllowed = roots.some((r) => real === r || real.startsWith(r + path.sep));
    if (!insideAllowed) {
      throw new Error(
        `Checkpoint directory "${real}" is outside configured ELUVIX_CHECKPOINT_ROOTS.`
      );
    }
  }
  return real;
}

function classifyTensorComponent(tensorName: string): string {
  if (tensorName.includes('ple') || tensorName.includes('ngram')) return 'ple_ngram';
  if (tensorName.includes('visual') || tensorName.includes('vision')) return 'vision';
  if (tensorName.includes('mtp')) return 'mtp_draft';
  if (tensorName.includes('experts') && !tensorName.includes('shared_expert')) {
    return 'routed_experts';
  }
  if (tensorName.includes('embed') || tensorName.includes('lm_head')) return 'embed_lm_head';
  return 'attn_shared_norms';
}

function readSafetensorsHeader(filePath: string): Record<string, any> {
  const fd = fs.openSync(filePath, 'r');
  try {
    const lenBuf = Buffer.allocUnsafe(8);
    const lenRead = fs.readSync(fd, lenBuf, 0, 8, 0);
    if (lenRead !== 8) {
      throw new Error(`Truncated safetensors header length in ${path.basename(filePath)}`);
    }
    const headerLenBig = lenBuf.readBigUInt64LE(0);
    if (headerLenBig <= 0n || headerLenBig > BigInt(MAX_HEADER_BYTES)) {
      throw new Error(
        `Invalid safetensors header size (${headerLenBig.toString()} bytes) in ${path.basename(filePath)}`
      );
    }
    const headerLen = Number(headerLenBig);
    const headerBuf = Buffer.allocUnsafe(headerLen);
    let offset = 0;
    while (offset < headerLen) {
      const n = fs.readSync(fd, headerBuf, offset, headerLen - offset, 8 + offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== headerLen) {
      throw new Error(`Incomplete safetensors JSON header in ${path.basename(filePath)}`);
    }
    return JSON.parse(headerBuf.toString('utf8')) as Record<string, any>;
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectSafetensorsCheckpoint(
  checkpointDir: string,
  options?: { availableVramGb?: number; arch?: string }
): SafetensorsCheckpointInspection {
  const realDir = validateSafeCheckpointPath(checkpointDir);

  let modelType: string | undefined;
  let quantizationConfig: Record<string, any> | null = null;
  let modulesToNotConvertCount = 0;

  const cfgPath = path.join(realDir, 'config.json');
  if (fs.existsSync(/*turbopackIgnore: true*/ cfgPath)) {
    const rawCfg = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ cfgPath, 'utf8')) as Record<string, any>;
    if (typeof rawCfg.model_type === 'string') modelType = rawCfg.model_type;
    if (rawCfg.quantization_config && typeof rawCfg.quantization_config === 'object') {
      const copy = { ...rawCfg.quantization_config };
      if (Array.isArray(copy.modules_to_not_convert)) {
        modulesToNotConvertCount = copy.modules_to_not_convert.length;
        delete copy.modules_to_not_convert;
      }
      quantizationConfig = copy;
    }
  }

  const entries = fs
    .readdirSync(/*turbopackIgnore: true*/ realDir)
    .filter((f) => f.endsWith('.safetensors'))
    .sort();
  if (entries.length === 0) {
    throw new Error(`No .safetensors shard files found in ${realDir}`);
  }

  const seenRealFiles = new Set<string>();
  const byDtypeBytes: Record<string, number> = {};
  const byComponentBytes: Record<string, number> = {};
  let totalBytes = 0;
  let shardCount = 0;

  for (const name of entries) {
    const absFile = path.join(realDir, name);
    const realFile = fs.realpathSync(/*turbopackIgnore: true*/ absFile);
    if (seenRealFiles.has(realFile)) continue;
    seenRealFiles.add(realFile);
    shardCount++;

    const header = readSafetensorsHeader(realFile);
    for (const [tensorName, meta] of Object.entries(header)) {
      if (tensorName === '__metadata__' || !meta || typeof meta !== 'object') continue;
      const offsets = (meta as any).data_offsets;
      const dtype = String((meta as any).dtype || 'UNKNOWN');
      if (!Array.isArray(offsets) || offsets.length !== 2) continue;
      const nbytes = Math.max(0, Number(offsets[1]) - Number(offsets[0]));
      totalBytes += nbytes;
      byDtypeBytes[dtype] = (byDtypeBytes[dtype] || 0) + nbytes;
      const comp = classifyTensorComponent(tensorName);
      byComponentBytes[comp] = (byComponentBytes[comp] || 0) + nbytes;
    }
  }

  const gib = 1024 ** 3;
  const round3 = (b: number) => Number((b / gib).toFixed(3));

  const byDtypeGiB: Record<string, number> = {};
  for (const [k, v] of Object.entries(byDtypeBytes).sort((a, b) => b[1] - a[1])) {
    byDtypeGiB[k] = round3(v);
  }
  const byComponentGiB: Record<string, number> = {};
  for (const [k, v] of Object.entries(byComponentBytes).sort((a, b) => b[1] - a[1])) {
    byComponentGiB[k] = round3(v);
  }

  const totalGiB = Number((totalBytes / gib).toFixed(2));
  const routedExpertsGiB = byComponentGiB.routed_experts || 0;
  const pleGiB = byComponentGiB.ple_ngram || 0;
  const availVram =
    typeof options?.availableVramGb === 'number' && Number.isFinite(options.availableVramGb) && options.availableVramGb > 0
      ? options.availableVramGb
      : undefined;

  const offloadParams: string[] = [];
  let estimatedCpuOffloadGiB = 0;
  if (availVram !== undefined && totalGiB > availVram * 0.88) {
    if (routedExpertsGiB > 4) {
      offloadParams.push('experts');
      estimatedCpuOffloadGiB += routedExpertsGiB;
    }
    if (pleGiB > 2 && totalGiB - estimatedCpuOffloadGiB > availVram * 0.85) {
      offloadParams.push('ngram_embedding');
      estimatedCpuOffloadGiB += pleGiB;
    }
  }

  const estimatedHbmAfterOffloadGiB = Number(
    Math.max(0, totalGiB - estimatedCpuOffloadGiB).toFixed(2)
  );
  const effectiveArch = options?.arch || os.arch();
  const recommendedBlockSize: 16 | 64 = effectiveArch === 'arm64' ? 64 : 16;

  return {
    checkpointDir: realDir,
    shardCount,
    ...(modelType ? { modelType } : {}),
    quantizationConfig,
    modulesToNotConvertCount,
    totalBytes,
    totalGiB,
    byDtypeGiB,
    byComponentGiB,
    recommendedOffload: {
      needed: offloadParams.length > 0,
      ...(availVram !== undefined ? { availableVramGb: availVram } : {}),
      offloadParams,
      estimatedHbmAfterOffloadGiB,
      estimatedCpuOffloadGiB: Number(estimatedCpuOffloadGiB.toFixed(2)),
      recommendedBlockSize,
      reason:
        offloadParams.length > 0
          ? `Checkpoint weighs ${totalGiB} GiB (> 88% of ${availVram} GiB HBM); offload [${offloadParams.join(', ')}] (${estimatedCpuOffloadGiB.toFixed(2)} GiB) over UVA/C2C to keep ~${estimatedHbmAfterOffloadGiB} GiB dense weights in HBM.`
          : availVram !== undefined
            ? `Checkpoint weighs ${totalGiB} GiB and fits cleanly inside ${availVram} GiB HBM without weight offload.`
            : `Inspected ${shardCount} shard(s) (${totalGiB} GiB total, zero payload bytes read).`,
    },
  };
}
