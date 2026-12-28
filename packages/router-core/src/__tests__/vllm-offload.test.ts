import { describe, it, expect } from 'vitest';
import {
  VLLM_OFFLOAD_PRESETS,
  buildVllmKvTransferConfig,
  buildVllmOffloadServeArgs,
  estimateVllmOffloadVramAdjustment,
  generateLmCacheConfigYaml,
  generateVllmOffloadComposeOverrideYaml,
  generateVllmOffloadLaunchScript,
  isLmCacheActive,
  isVllmOffloadActive,
  mergeVllmOffloadArgs,
  needsNvramStorageMount,
  normalizeVllmOffloadConfig,
  sanitizeGpuMemoryUtilization,
  sanitizeSecondaryTiers,
  sanitizeVllmConfigFilePath,
  sanitizeVllmStoragePath,
  type VllmOffloadConfig,
} from '../vllm-offload.js';
import {
  extractVllmServeArgs,
  generateVllmRecipeComposeOverrideYaml,
  generateVllmRecipeLaunchScript,
  type VllmRecipeConfig,
} from '../vllm-recipes.js';

describe('@eluvixos/router-core/vllm-offload', () => {
  it('exposes all 5 presets and normalizes active vs inactive configs cleanly', () => {
    expect(Object.keys(VLLM_OFFLOAD_PRESETS)).toEqual([
      'tiered-kv-nvme',
      'lmcache-nvme',
      'weight-uva-cxl',
      'weight-async-prefetch',
      'hybrid-kv-and-weights',
    ]);

    expect(normalizeVllmOffloadConfig(undefined)).toBeUndefined();
    expect(normalizeVllmOffloadConfig({ enabled: false, gpuMemoryUtilization: 0.9 })).toBeUndefined();
    expect(isVllmOffloadActive({ enabled: false })).toBe(false);

    const normalized = normalizeVllmOffloadConfig(VLLM_OFFLOAD_PRESETS['tiered-kv-nvme'].config);
    expect(normalized).toBeDefined();
    expect(isVllmOffloadActive(normalized)).toBe(true);
    expect(normalized!.gpuMemoryUtilization).toBe(0.9);
    expect(normalized!.kvOffload?.connector).toBe('OffloadingConnector');
    expect(normalized!.kvOffload?.cpuBytesToUseGb).toBe(32);
    expect(normalized!.kvOffload?.secondaryTiers).toEqual(['STORAGE']);
  });

  it('builds exact v0.14+ TieringOffloadingSpec, CPUOffloadingSpec, and FSOffloadingSpec --kv-transfer-config args', () => {
    const cfg = VLLM_OFFLOAD_PRESETS['tiered-kv-nvme'].config;
    const kvTransfer = buildVllmKvTransferConfig(cfg);
    expect(kvTransfer).toEqual({
      kv_connector: 'OffloadingConnector',
      kv_role: 'kv_both',
      kv_connector_extra_config: {
        spec_name: 'TieringOffloadingSpec',
        cpu_bytes_to_use: 34359738368,
        eviction_policy: 'lru',
        secondary_tiers: [
          {
            type: 'fs',
            root_dir: '/mnt/nvme/vllm-kv',
            n_read_threads: 16,
            n_write_threads: 16,
          },
        ],
      },
    });

    const containerKvTransfer = buildVllmKvTransferConfig(cfg, { containerMode: true });
    expect((containerKvTransfer!.kv_connector_extra_config as any).secondary_tiers[0].root_dir).toBe(
      '/var/cache/vllm-nvram'
    );

    const cpuOnly = buildVllmKvTransferConfig({
      enabled: true,
      kvOffload: {
        enabled: true,
        connector: 'OffloadingConnector',
        cpuBytesToUseGb: 64,
        evictionPolicy: 'arc',
        secondaryTiers: ['CXL'],
      },
    });
    expect(cpuOnly).toEqual({
      kv_connector: 'OffloadingConnector',
      kv_role: 'kv_both',
      kv_connector_extra_config: {
        spec_name: 'CPUOffloadingSpec',
        cpu_bytes_to_use: 64 * 1024 * 1024 * 1024,
        eviction_policy: 'arc',
      },
    });

    const fsGds = buildVllmKvTransferConfig({
      enabled: true,
      nvramMountPath: '/mnt/nvme/gds-kv',
      kvOffload: {
        enabled: true,
        connector: 'OffloadingConnector',
        specName: 'FSOffloadingSpec',
        fsReadThreads: 32,
      },
    });
    expect(fsGds).toEqual({
      kv_connector: 'OffloadingConnector',
      kv_role: 'kv_both',
      kv_connector_extra_config: {
        spec_name: 'FSOffloadingSpec',
        fs_backend: 'gds',
        root_dir: '/mnt/nvme/gds-kv',
        gds_max_io_threads: 32,
      },
    });

    const args = buildVllmOffloadServeArgs(cfg);
    expect(args).toEqual([
      '--gpu-memory-utilization',
      '0.90',
      '--kv-transfer-config',
      JSON.stringify(kvTransfer),
    ]);
  });

  it('builds LMCacheConnectorV1 args and generates lmcache_config.yaml for host and container modes', () => {
    const cfg = VLLM_OFFLOAD_PRESETS['lmcache-nvme'].config;
    expect(isLmCacheActive(cfg)).toBe(true);
    expect(needsNvramStorageMount(cfg)).toBe(true);

    const args = buildVllmOffloadServeArgs(cfg);
    expect(args).toContain('--kv-transfer-config');
    expect(args[args.indexOf('--kv-transfer-config') + 1]).toBe(
      JSON.stringify({ kv_connector: 'LMCacheConnectorV1', kv_role: 'kv_both' })
    );

    const bareMetalYaml = generateLmCacheConfigYaml(cfg, { containerMode: false })!;
    expect(bareMetalYaml).toContain('chunk_size: 256');
    expect(bareMetalYaml).toContain('local_cpu: true');
    expect(bareMetalYaml).toContain('max_local_cpu_size: 16');
    expect(bareMetalYaml).toContain('local_disk: "file:///mnt/nvme/lmcache/"');
    expect(bareMetalYaml).toContain('max_local_disk_size: 100');
    expect(bareMetalYaml).toContain('save_decode_cache: false');
    expect(bareMetalYaml).toContain('use_odirect: true');

    const containerYaml = generateLmCacheConfigYaml(cfg, { containerMode: true })!;
    expect(containerYaml).toContain('local_disk: "file:///var/cache/lmcache/"');
    expect(generateLmCacheConfigYaml(VLLM_OFFLOAD_PRESETS['weight-uva-cxl'].config)).toBeUndefined();
  });

  it('builds UVA weight offload (--cpu-offload-gb, --cpu-offload-params) and async layerwise prefetch flags with bounded group counts', () => {
    const uvaArgs = buildVllmOffloadServeArgs({
      ...VLLM_OFFLOAD_PRESETS['weight-uva-cxl'].config,
      weightOffload: { mode: 'uva', cpuOffloadGb: 32, offloadParams: ['experts'] },
    });
    expect(uvaArgs).toEqual([
      '--gpu-memory-utilization',
      '0.90',
      '--cpu-offload-gb',
      '32',
      '--cpu-offload-params',
      'experts',
    ]);

    const prefetchArgs = buildVllmOffloadServeArgs({
      enabled: true,
      gpuMemoryUtilization: 0.9,
      weightOffload: {
        mode: 'prefetch',
        groupSize: 4,
        numInGroup: 99, // must clamp <= groupSize
        prefetchStep: 1,
      },
    });
    expect(prefetchArgs).toEqual([
      '--gpu-memory-utilization',
      '0.90',
      '--offload-backend',
      'prefetch',
      '--offload-group-size',
      '4',
      '--offload-num-in-group',
      '4',
      '--offload-prefetch-step',
      '1',
    ]);
  });

  it('merges offload flags onto existing argv without duplicates', () => {
    const merged = mergeVllmOffloadArgs(
      [
        'meta-llama/Llama-3.3-70B-Instruct',
        '--gpu-memory-utilization=0.85',
        '--tensor-parallel-size',
        '4',
        '--cpu-offload-gb',
        '8',
      ],
      VLLM_OFFLOAD_PRESETS['hybrid-kv-and-weights'].config
    );

    expect(merged.filter((t) => t.startsWith('--gpu-memory-utilization'))).toHaveLength(1);
    expect(merged.filter((t) => t.startsWith('--cpu-offload-gb'))).toHaveLength(1);
    expect(merged).toContain('--tensor-parallel-size');
    expect(merged).toContain('4');
    expect(merged).toContain('0.88');
    expect(merged).toContain('32');
  });

  it('sanitizes storage paths, utilization bounds, secondary tiers, and shell script arguments', () => {
    expect(sanitizeGpuMemoryUtilization(2.5)).toBe(0.98);
    expect(sanitizeGpuMemoryUtilization(-1, 0.9)).toBe(0.9);
    expect(sanitizeGpuMemoryUtilization(0.01)).toBe(0.1);

    expect(sanitizeVllmStoragePath('/mnt/nvme/kv/', '/fallback')).toBe('/mnt/nvme/kv');
    expect(sanitizeVllmStoragePath('/mnt/nvme/../etc/passwd', '/fallback')).toBe('/fallback');
    expect(sanitizeVllmStoragePath('/mnt/nvme; rm -rf /', '/fallback')).toBe('/fallback');
    expect(sanitizeVllmStoragePath('$(whoami)/mnt', '/fallback')).toBe('/fallback');
    expect(sanitizeVllmConfigFilePath('../../etc/shadow', './lmcache_config.yaml')).toBe('./lmcache_config.yaml');

    expect(sanitizeSecondaryTiers(['CXL', 'BAD', 'NVRAM', 'CXL'])).toEqual(['CXL', 'NVRAM']);
    expect(sanitizeSecondaryTiers(['INVALID'])).toEqual(['STORAGE']);

    const script = generateVllmOffloadLaunchScript(
      'vllm-1;id',
      'Test$(whoami)',
      'org/model$(touch /tmp/pwn)',
      {
        enabled: true,
        gpuMemoryUtilization: 0.9,
        kvOffload: {
          enabled: true,
          connector: 'LMCacheConnectorV1',
          kvRole: 'kv_both',
          lmcache: {
            localDiskPath: '/mnt/nvme/lmcache;whoami',
            configFilePath: '$(id)',
          },
        },
        weightOffload: { mode: 'uva', cpuOffloadGb: 24 },
      },
      { port: 8000, tensorParallelSize: 2, kvCacheDtype: 'fp8_e4m3' }
    );

    // Unsafe path/config strings fell back cleanly, model name is single-quoted
    expect(script).toContain("'/mnt/nvme/lmcache'");
    expect(script).toContain("'./lmcache_config.yaml'");
    expect(script).toContain("'org/model$(touch /tmp/pwn)'");
    expect(script).toContain("LMCACHE_CONFIG_FILE='./lmcache_config.yaml'");

    const composeYaml = generateVllmOffloadComposeOverrideYaml(
      'Qwen/Qwen3-32B',
      VLLM_OFFLOAD_PRESETS['tiered-kv-nvme'].config,
      { port: 8000, gpuVendor: 'nvidia' }
    );
    expect(composeYaml).toContain('build: !reset null');
    expect(composeYaml).toContain('/mnt/nvme/vllm-kv:/var/cache/vllm-nvram');
    expect(composeYaml).toContain('"--gpu-memory-utilization"');
    expect(composeYaml).toContain('"0.90"');
    expect(composeYaml).toContain('TieringOffloadingSpec');
  });

  it('composes cleanly with vllm-recipes.ts while leaving recipe output identical when omitted', () => {
    const recipe: VllmRecipeConfig = {
      hfId: 'Qwen/Qwen3-32B',
      hardware: 'rtx_4090',
      modelId: 'Qwen/Qwen3-32B-AWQ',
      dockerImage: 'vllm/vllm-openai:latest',
      argv: ['vllm', 'serve', 'Qwen/Qwen3-32B-AWQ', '--quantization', 'awq', '--gpu-memory-utilization', '0.85'],
      applyToCompose: true,
    };

    const baselineServe = extractVllmServeArgs(recipe, { port: 8000 });
    const baselineDisabled = extractVllmServeArgs(recipe, {
      port: 8000,
      offload: { enabled: false, gpuMemoryUtilization: 0.9 },
    });
    expect(baselineDisabled).toEqual(baselineServe);
    expect(baselineServe).toContain('0.85');

    const withOffloadServe = extractVllmServeArgs(recipe, {
      port: 8000,
      offload: VLLM_OFFLOAD_PRESETS['lmcache-nvme'].config,
    });
    expect(withOffloadServe.filter((t) => t === '--gpu-memory-utilization')).toHaveLength(1);
    expect(withOffloadServe).toContain('0.90');
    expect(withOffloadServe).toContain('--kv-transfer-config');

    const scriptWithOffload = generateVllmRecipeLaunchScript('vllm-1', 'Qwen', recipe, {
      port: 8000,
      offload: VLLM_OFFLOAD_PRESETS['lmcache-nvme'].config,
    });
    expect(scriptWithOffload).toContain('export LMCACHE_CONFIG_FILE=');
    expect(scriptWithOffload).toContain('/mnt/nvme/lmcache:/var/cache/lmcache');

    const composeWithOffload = generateVllmRecipeComposeOverrideYaml(recipe, {
      port: 8000,
      offload: VLLM_OFFLOAD_PRESETS['lmcache-nvme'].config,
    });
    expect(composeWithOffload).toContain('LMCACHE_CONFIG_FILE: "/config/lmcache_config.yaml"');
    expect(composeWithOffload).toContain('./docker/runtime-config/lmcache_config.yaml:/config/lmcache_config.yaml:ro');
    expect(composeWithOffload).toContain('/mnt/nvme/lmcache:/var/cache/lmcache');
  });

  it('estimates HBM VRAM reductions accurately across UVA, prefetch, and KV tiering', () => {
    const base = estimateVllmOffloadVramAdjustment(40, 8, undefined);
    expect(base).toEqual({
      weightsGb: 40,
      kvCacheGb: 8,
      totalGb: 48,
      offloadedWeightsGb: 0,
      offloadedKvGb: 0,
    });

    const uvaAndKv = estimateVllmOffloadVramAdjustment(
      40,
      8,
      VLLM_OFFLOAD_PRESETS['hybrid-kv-and-weights'].config
    );
    expect(uvaAndKv.weightsGb).toBe(10); // max(floor=10, 40-32=8) -> 10
    expect(uvaAndKv.kvCacheGb).toBe(4);
    expect(uvaAndKv.totalGb).toBe(14);
    expect(uvaAndKv.offloadedWeightsGb).toBe(30);
    expect(uvaAndKv.offloadedKvGb).toBe(4);

    const prefetch = estimateVllmOffloadVramAdjustment(40, 8, {
      enabled: true,
      weightOffload: { mode: 'prefetch', groupSize: 4, numInGroup: 2, prefetchStep: 1 },
    });
    expect(prefetch.weightsGb).toBe(20);
    expect(prefetch.kvCacheGb).toBe(8);
  });
});
