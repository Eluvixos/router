import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Node, Edge } from '@xyflow/react';
import { VLLM_OFFLOAD_PRESETS } from '@eluvixos/router-core/vllm-offload';
import { compileGraph } from '../orchestration/compiler';
import { decompileConfigToGraph } from '../orchestration/decompiler';
import { analyzeGraphDiagnostics, applyDiagnosticFix } from '../orchestration/diagnostics';
import { diffRouterConfigs } from '../config-diff';
import { sanitizeLoadedConfig, validateConfig } from '../router';
import { orchestratorManager } from '../orchestration/manager';
import type { CommandExecutionResult } from '../orchestration/executor';

describe('Next.js vLLM HBM + NVRAM Offloading Integration', () => {
  let tmpConfigDir: string;
  let tmpDataDir: string;
  let tmpRuntimeDir: string;
  let prevXdgConfig: string | undefined;
  let prevXdgData: string | undefined;
  let prevRuntimeDir: string | undefined;

  beforeEach(() => {
    prevXdgConfig = process.env.XDG_CONFIG_HOME;
    prevXdgData = process.env.XDG_DATA_HOME;
    prevRuntimeDir = process.env.ELUVIX_RUNTIME_CONFIG_DIR;
    tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-offload-cfg-'));
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-offload-data-'));
    tmpRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-offload-rt-'));
    process.env.XDG_CONFIG_HOME = tmpConfigDir;
    process.env.XDG_DATA_HOME = tmpDataDir;
    process.env.ELUVIX_RUNTIME_CONFIG_DIR = tmpRuntimeDir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    if (prevRuntimeDir === undefined) delete process.env.ELUVIX_RUNTIME_CONFIG_DIR;
    else process.env.ELUVIX_RUNTIME_CONFIG_DIR = prevRuntimeDir;
    fs.rmSync(tmpConfigDir, { recursive: true, force: true });
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpRuntimeDir, { recursive: true, force: true });
  });

  it('compiles vllmOffload artifacts conditionally and round-trips through decompiler and diff', () => {
    const plainNode: Node = {
      id: 'vllm-1',
      type: 'vllmNode',
      position: { x: 100, y: 100 },
      data: {
        label: 'vLLM Engine',
        endpoint: 'http://localhost:8000',
        selectedModel: 'meta-llama/Llama-3.3-70B-Instruct',
      },
    };
    const plainCompiled = compileGraph([plainNode], []);
    expect(plainCompiled.rawRouterConfig.upstreams[0].vllmOffload).toBeUndefined();
    expect(plainCompiled.vllmOffloadSetup).toBeUndefined();
    expect(plainCompiled.lmcacheConfigYaml).toBeUndefined();
    expect(plainCompiled.vllmComposeOverrideYaml).toBeUndefined();

    const offloadNode: Node = {
      id: 'vllm-1',
      type: 'vllmNode',
      position: { x: 100, y: 100 },
      data: {
        label: 'vLLM LMCache Engine',
        endpoint: 'http://localhost:8000',
        selectedModel: 'Qwen/Qwen3-32B',
        vllmOffload: VLLM_OFFLOAD_PRESETS['lmcache-nvme'].config,
      },
    };
    const offloadCompiled = compileGraph([offloadNode], []);
    expect(offloadCompiled.rawRouterConfig.upstreams[0].vllmOffload).toMatchObject({
      enabled: true,
      gpuMemoryUtilization: 0.9,
      kvOffload: { connector: 'LMCacheConnectorV1' },
    });
    expect(offloadCompiled.vllmOffloadSetup).toContain('LMCACHE_CONFIG_FILE');
    expect(offloadCompiled.lmcacheConfigYaml).toContain('file:///mnt/nvme/lmcache/');
    expect(offloadCompiled.vllmComposeOverrideYaml).toContain('LMCacheConnectorV1');
    expect(offloadCompiled.disaggregatedSetup).toContain('HBM + NVRAM Offload Profile');

    const decompiled = decompileConfigToGraph(offloadCompiled.rawRouterConfig);
    const restoredVllm = decompiled.nodes.find((n) => n.id === 'vllm-1');
    expect((restoredVllm?.data as any)?.vllmOffload).toEqual(
      offloadCompiled.rawRouterConfig.upstreams[0].vllmOffload
    );

    const diff = diffRouterConfigs(plainCompiled.rawRouterConfig, offloadCompiled.rawRouterConfig);
    expect(diff.isEmpty).toBe(false);
    expect(diff.changed.some((c) => c.fields.includes('vllmOffload'))).toBe(true);
  });

  it('composes vllmOffload with vllmRecipe inside compileGraph', () => {
    const combinedNode: Node = {
      id: 'vllm-1',
      type: 'vllmNode',
      position: { x: 100, y: 100 },
      data: {
        label: 'vLLM Recipe + Tiered Offload',
        endpoint: 'http://localhost:8000',
        selectedModel: 'Qwen/Qwen3-32B-AWQ',
        vllmRecipe: {
          hfId: 'Qwen/Qwen3-32B',
          hardware: 'rtx_4090',
          modelId: 'Qwen/Qwen3-32B-AWQ',
          dockerImage: 'vllm/vllm-openai:latest',
          argv: ['vllm', 'serve', 'Qwen/Qwen3-32B-AWQ', '--quantization', 'awq'],
          applyToCompose: true,
        },
        vllmOffload: VLLM_OFFLOAD_PRESETS['tiered-kv-nvme'].config,
      },
    };
    const compiled = compileGraph([combinedNode], []);
    expect(compiled.vllmRecipeSetup).toContain('TieringOffloadingSpec');
    expect(compiled.vllmComposeOverrideYaml).toContain('OffloadingConnector');
    expect(compiled.vllmComposeOverrideYaml).toContain('/mnt/nvme/vllm-kv:/var/cache/vllm-nvram');
  });

  it('reduces estimated VRAM when offloading is active and fixes connector/prefetch conflicts and 4-bit overcommit', () => {
    const base70B: Node = {
      id: 'vllm-70b',
      type: 'vllmNode',
      position: { x: 100, y: 100 },
      data: {
        endpoint: 'http://localhost:8000',
        selectedModel: 'meta-llama/Llama-3.3-70B-Instruct',
        quantization: { enabled: true, format: 'nvfp4' },
        maxContextTokens: 32768,
      },
    };
    const inNode: Node = { id: 'in-1', type: 'inputNode', position: { x: 0, y: 100 }, data: {} };
    const edges: Edge[] = [{ id: 'e1', source: 'in-1', target: 'vllm-70b' }];

    const overcommitReport = analyzeGraphDiagnostics([inNode, base70B], edges, 24);
    const offloadRec = overcommitReport.diagnostics.find((d) => d.id === 'vllm-offload-recommended-vllm-70b');
    expect(offloadRec).toBeDefined();
    expect(offloadRec!.fixAction?.kind).toBe('enable-vllm-offload');

    const fixedOvercommit = applyDiagnosticFix([inNode, base70B], edges, offloadRec!);
    const afterReport = analyzeGraphDiagnostics(fixedOvercommit.nodes, fixedOvercommit.edges, 24);
    expect(afterReport.perNodeVramGb['vllm-70b']).toBeLessThan(overcommitReport.perNodeVramGb['vllm-70b']);

    // Conflict: NixlConnector disagg + OffloadingConnector, plus invalid prefetch bounds
    const conflictNode: Node = {
      id: 'vllm-conflict',
      type: 'vllmNode',
      position: { x: 100, y: 100 },
      data: {
        endpoint: 'http://localhost:8000',
        selectedModel: 'Qwen/Qwen3-32B',
        disaggregation: { role: 'prefill', kvConnector: 'NixlConnector' },
        vllmOffload: {
          enabled: true,
          gpuMemoryUtilization: 0.9,
          kvOffload: {
            enabled: true,
            connector: 'OffloadingConnector',
            kvRole: 'kv_both',
            cpuBytesToUseGb: 32,
            secondaryTiers: ['STORAGE'],
          },
          weightOffload: {
            mode: 'prefetch',
            groupSize: 4,
            numInGroup: 8,
            prefetchStep: 1,
          },
        },
      },
    };
    const conflictEdges: Edge[] = [{ id: 'e2', source: 'in-1', target: 'vllm-conflict' }];
    const conflictReport = analyzeGraphDiagnostics([inNode, conflictNode], conflictEdges, 128);
    const connConflict = conflictReport.diagnostics.find(
      (d) => d.id === 'vllm-offload-connector-conflict-vllm-conflict'
    );
    const prefetchConflict = conflictReport.diagnostics.find(
      (d) => d.id === 'vllm-offload-prefetch-bounds-vllm-conflict'
    );
    expect(connConflict?.code).toBe('VLLM_OFFLOAD_CONFLICT');
    expect(prefetchConflict?.code).toBe('VLLM_OFFLOAD_CONFLICT');

    const step1 = applyDiagnosticFix([inNode, conflictNode], conflictEdges, connConflict!);
    const step2 = applyDiagnosticFix(step1.nodes, step1.edges, prefetchConflict!);
    const cleanReport = analyzeGraphDiagnostics(step2.nodes, step2.edges, 128);
    expect(cleanReport.diagnostics.filter((d) => d.code === 'VLLM_OFFLOAD_CONFLICT')).toHaveLength(0);
  });

  it('validates vllmOffload fields in router.ts and rejects unsafe paths or bounds', () => {
    const valid = {
      upstreams: [
        {
          id: 'vllm-1',
          name: 'vLLM',
          type: 'vllm',
          endpoint: 'http://127.0.0.1:8000',
          models: ['Qwen/Qwen3-32B'],
          vllmOffload: VLLM_OFFLOAD_PRESETS['tiered-kv-nvme'].config,
        },
      ],
    };
    expect(() => validateConfig(valid)).not.toThrow();

    const badUtil = structuredClone(valid);
    badUtil.upstreams[0].vllmOffload.gpuMemoryUtilization = 1.5;
    expect(() => validateConfig(badUtil)).toThrow(/gpuMemoryUtilization/);

    const badPath = structuredClone(valid);
    badPath.upstreams[0].vllmOffload.nvramMountPath = '/mnt/../etc/passwd';
    expect(() => validateConfig(badPath)).toThrow(/unsafe vllmOffload\.nvramMountPath/);

    const sanitized = sanitizeLoadedConfig({
      upstreams: [
        ...valid.upstreams,
        badPath.upstreams[0],
      ],
    });
    expect(sanitized.config.upstreams).toHaveLength(1);
    expect(sanitized.warnings.some((w) => w.includes('nvramMountPath'))).toBe(true);
  });

  it('writes vllm-offload.sh, lmcache_config.yaml, and docker-compose override during compose deploy and cleans up when removed', async () => {
    const okCmd = (command: string, args: string[], stdout = ''): CommandExecutionResult => ({
      success: true,
      command,
      args,
      stdout,
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    });

    const commands: Array<{ cmd: string; args: string[] }> = [];
    vi.spyOn(orchestratorManager, 'runCommand').mockImplementation(async (cmd, args) => {
      commands.push({ cmd, args });
      if (cmd === 'docker' && args[0] === 'info') return okCmd(cmd, args, '27.0.0');
      if (cmd === 'bash' && args.includes('detect')) return okCmd(cmd, args, '{"vendor":"nvidia","model":"RTX 4090","gpuCount":1}');
      return okCmd(cmd, args, 'ok');
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    );

    const offloadConfig = {
      strategy: 'cost-complexity',
      upstreams: [
        {
          id: 'vllm-1',
          name: 'vLLM Offload',
          type: 'vllm',
          endpoint: 'http://127.0.0.1:8000',
          models: ['Qwen/Qwen3-32B'],
          vllmOffload: VLLM_OFFLOAD_PRESETS['lmcache-nvme'].config,
        },
      ],
    };

    const resWithOffload = await orchestratorManager.deploy({
      tier: 'compose',
      compiledConfigs: {
        rawRouterConfig: offloadConfig,
        eluvixJson: JSON.stringify(offloadConfig),
        bifrostYaml: 'routing_strategy: cost-complexity\n',
      },
    });
    expect(resWithOffload.success).toBe(true);

    const offloadScriptPath = path.join(tmpRuntimeDir, 'vllm-offload.sh');
    const lmcachePath = path.join(tmpRuntimeDir, 'lmcache_config.yaml');
    const composeOverridePath = path.join(tmpRuntimeDir, 'docker-compose.vllm-recipe.yml');
    expect(fs.existsSync(offloadScriptPath)).toBe(true);
    expect(fs.existsSync(lmcachePath)).toBe(true);
    expect(fs.existsSync(composeOverridePath)).toBe(true);
    expect(fs.readFileSync(lmcachePath, 'utf-8')).toContain('local_disk: "file:///var/cache/lmcache/"');
    expect(fs.readFileSync(composeOverridePath, 'utf-8')).toContain('LMCACHE_CONFIG_FILE: "/config/lmcache_config.yaml"');

    const composeCall = commands.find((c) => c.cmd === 'docker' && c.args[0] === 'compose');
    expect(composeCall?.args).toContain(composeOverridePath);

    // Removing offload cleans up all runtime artifacts
    commands.length = 0;
    const plainConfig = {
      strategy: 'cost-complexity',
      upstreams: [
        { id: 'vllm-1', name: 'Plain vLLM', type: 'vllm', endpoint: 'http://127.0.0.1:8000', models: ['*'] },
      ],
    };
    const resPlain = await orchestratorManager.deploy({
      tier: 'compose',
      compiledConfigs: {
        rawRouterConfig: plainConfig,
        eluvixJson: JSON.stringify(plainConfig),
      },
    });
    expect(resPlain.success).toBe(true);
    expect(fs.existsSync(offloadScriptPath)).toBe(false);
    expect(fs.existsSync(lmcachePath)).toBe(false);
    expect(fs.existsSync(composeOverridePath)).toBe(false);
  });
});
