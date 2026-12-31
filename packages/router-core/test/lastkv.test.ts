import { describe, expect, it } from 'vitest';
import { estimateKvCacheFootprint } from '../src/kv-math.js';
import { alignBlockHashesToLastKvDonorChunks } from '../src/prefix-radix.js';
import { resolveLastKvOverlayForVendor } from '../src/vllm-recipes.js';

describe('LastKV 10L->1L KV math, APC donor alignment & ROCm guard', () => {
  it('computes ~10x BF16 KV compression at 256K tokens on lastkv-qwen4-preview', () => {
    const est = estimateKvCacheFootprint({
      modelArch: 'lastkv-qwen4-preview',
      kvPrecision: 'bf16',
      tokens: 262144,
    });
    expect(est.architecture).toBe('LASTKV_1L');
    expect(est.kibPerToken).toBeLessThan(2.2);
    expect(est.lastKvCompressionRatio).toBeGreaterThan(9.2);
  });

  it('aligns cold block hashes to 16-block (1024-token) donor chunks excluding 32-block Full-KV tail', () => {
    const hashes = Array.from({ length: 70 }, (_, i) => `h_${i}`);
    const aligned = alignBlockHashesToLastKvDonorChunks(hashes, 32);
    expect(aligned.length).toBe(32); // floor((70 - 32)/16) * 16 = 32
  });

  it('auto-disables lastkv_1l on AMD ROCm with an explicit adjustment reason', () => {
    const rocm = resolveLastKvOverlayForVendor('amd', true);
    expect(rocm.active).toBe(false);
    expect(rocm.adjustment?.used).toBe('disabled');
    const cuda = resolveLastKvOverlayForVendor('nvidia', true);
    expect(cuda.active).toBe(true);
    expect(cuda.dockerImageOverride).toContain('vllm-lastkv');
  });
});
