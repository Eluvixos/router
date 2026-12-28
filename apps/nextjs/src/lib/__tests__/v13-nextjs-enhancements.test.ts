import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmpDir: string;
const savedEnv: Record<string, string | undefined> = {};

let core: typeof import('@eluvixos/router-core');
let inspectRoute: typeof import('../../app/api/v1/vllm/inspect-checkpoint/route');
let metricsRoute: typeof import('../../app/api/v1/metrics/route');
let compiler: typeof import('../orchestration/compiler');
let decompiler: typeof import('../orchestration/decompiler');
let diagnostics: typeof import('../orchestration/diagnostics');

function writeTinySafetensors(filePath: string) {
  const headerJson = JSON.stringify({
    'model.layers.0.self_attn.q_proj.weight': {
      dtype: 'BF16',
      shape: [64, 64],
      data_offsets: [0, 8192],
    },
  });
  const headerBuf = Buffer.from(headerJson, 'utf8');
  const lenBuf = Buffer.allocUnsafe(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  fs.writeFileSync(filePath, Buffer.concat([lenBuf, headerBuf, Buffer.alloc(16)]));
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-v13-next-'));
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'HOME', 'ADMIN_PASSWORD']) {
    savedEnv[k] = process.env[k];
  }
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
  process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
  process.env.HOME = tmpDir;
  process.env.ADMIN_PASSWORD = 'v13-test-admin-password-!23';

  core = await import('@eluvixos/router-core');
  inspectRoute = await import('../../app/api/v1/vllm/inspect-checkpoint/route');
  metricsRoute = await import('../../app/api/v1/metrics/route');
  compiler = await import('../orchestration/compiler');
  decompiler = await import('../orchestration/decompiler');
  diagnostics = await import('../orchestration/diagnostics');
});

afterAll(() => {
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'HOME', 'ADMIN_PASSWORD']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('v1.3 Next.js API, Compiler, Decompiler & Diagnostics Enhancements', () => {
  it('#4 /api/v1/vllm/inspect-checkpoint enforces admin auth (401/403) and returns inspection (200)', async () => {
    const ckptDir = path.join(tmpDir, 'sample-ckpt');
    fs.mkdirSync(ckptDir, { recursive: true });
    writeTinySafetensors(path.join(ckptDir, 'model.safetensors'));

    const unauthRes = await inspectRoute.POST(
      new Request('http://localhost:3000/api/v1/vllm/inspect-checkpoint', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ checkpointDir: ckptDir }),
      })
    );
    expect(unauthRes.status).toBe(401);

    const operatorKey = core.createNamedApiKey({ label: 'op-key', userId: 'op-1', role: 'operator' });
    const forbiddenRes = await inspectRoute.POST(
      new Request('http://localhost:3000/api/v1/vllm/inspect-checkpoint', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${operatorKey.key}`,
        },
        body: JSON.stringify({ checkpointDir: ckptDir }),
      })
    );
    expect(forbiddenRes.status).toBe(403);

    const adminRes = await inspectRoute.POST(
      new Request('http://localhost:3000/api/v1/vllm/inspect-checkpoint', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env.ADMIN_PASSWORD}`,
        },
        body: JSON.stringify({ checkpointDir: ckptDir }),
      })
    );
    expect(adminRes.status).toBe(200);
    const payload = await adminRes.json();
    expect(payload.success).toBe(true);
    expect(payload.inspection.shardCount).toBe(1);
    expect(payload.inspection.byDtypeGiB.BF16).toBeTypeOf('number');
  });

  it('#1/#2/#5/#6 Compiler + Decompiler + Diagnostics support llamacppNode, neuralClassifier, ettcRouting, and blockSize=64', () => {
    const nodes: any[] = [
      { id: 'in-1', type: 'inputNode', position: { x: 0, y: 0 }, data: {} },
      {
        id: 'sg-1',
        type: 'semanticGuardNode',
        position: { x: 250, y: 0 },
        data: {
          threshold: 0.85,
          enforcementAction: 'block',
          neuralClassifier: {
            enabled: true,
            upstreamId: 'lc-1',
            model: 'Qwen/Qwen3Guard-Gen-4B',
            failClosed: true,
            checkOutput: true,
          },
        },
      },
      {
        id: 'sw-1',
        type: 'switchyardNode',
        position: { x: 550, y: 0 },
        data: {
          strategy: 'cost-complexity',
          kvPrefixAffinity: true,
          ettcRouting: true,
        },
      },
      {
        id: 'lc-1',
        type: 'llamacppNode',
        position: { x: 900, y: 0 },
        data: {
          label: 'Local llama.cpp',
          endpoint: 'http://localhost:8081',
          priority: 24,
          selectedModel: 'Qwen3-14B-Q4_K_M.gguf',
          llamacpp: {
            ctxSize: 4096,
            parallelSlots: 8, // Triggers LLAMACPP_CONTEXT_SQUEEZE warning
            nGpuLayers: -1,
            flashAttn: true,
            cacheTypeK: 'q8_0',
            cacheTypeV: 'q8_0',
          },
        },
      },
      {
        id: 'vllm-1',
        type: 'vllmNode',
        position: { x: 900, y: 350 },
        data: {
          label: 'vLLM Node',
          endpoint: 'http://localhost:8000',
          priority: 30,
          disaggregation: { kvCacheDtype: 'nvfp4' },
          vllmOffload: {
            enabled: true,
            kvOffload: {
              enabled: true,
              connector: 'OffloadingConnector',
              specName: 'CPUOffloadingSpec',
              blockSize: 16, // Triggers fix-vllm-offload-block-size warning
            },
          },
        },
      },
    ];
    const edges: any[] = [
      { id: 'e1', source: 'in-1', target: 'sg-1' },
      { id: 'e2', source: 'sg-1', target: 'sw-1' },
      { id: 'e3', source: 'sw-1', target: 'lc-1' },
      { id: 'e4', source: 'sw-1', target: 'vllm-1' },
    ];

    const compiled = compiler.compileGraph(nodes, edges);
    expect(compiled.rawRouterConfig.switchyard.ettcRouting).toBe(true);
    expect(compiled.rawRouterConfig.promptGuard.neuralClassifier).toMatchObject({
      enabled: true,
      upstreamId: 'lc-1',
      model: 'Qwen/Qwen3Guard-Gen-4B',
      failClosed: true,
      checkOutput: true,
    });
    expect(compiled.llamacppSetup).toContain('llama-server');
    expect(compiled.llamacppSetup).toContain('-np 8');

    const diags = compiled.diagnostics!.diagnostics;
    const squeezeWarn = diags.find((d) => d.code === 'LLAMACPP_CONTEXT_SQUEEZE');
    expect(squeezeWarn).toBeDefined();
    const blockWarn = diags.find((d) => d.fixAction?.kind === 'fix-vllm-offload-block-size');
    expect(blockWarn).toBeDefined();

    const fixed = diagnostics.applyDiagnosticFix(nodes, edges, blockWarn!);
    const fixedVllm = fixed.nodes.find((n) => n.id === 'vllm-1');
    expect((fixedVllm?.data as any).vllmOffload.kvOffload.blockSize).toBe(64);

    // Round-trip decompile preserves llamacppNode, neuralClassifier, and ettcRouting
    const roundTrip = decompiler.decompileConfigToGraph(compiled.rawRouterConfig);
    expect(roundTrip.nodes.some((n) => n.id === 'lc-1' && n.type === 'llamacppNode')).toBe(true);
    const sgDecomp = roundTrip.nodes.find((n) => n.type === 'semanticGuardNode');
    expect((sgDecomp?.data as any).neuralClassifier?.enabled).toBe(true);
    const swDecomp = roundTrip.nodes.find((n) => n.type === 'switchyardNode');
    expect((swDecomp?.data as any).ettcRouting).toBe(true);
  });

  it('#5 GET /api/v1/metrics exports Prometheus telemetry cleanly', async () => {
    const res = await metricsRoute.GET(
      new Request('http://localhost:3000/api/v1/metrics', {
        headers: { authorization: `Bearer ${process.env.ADMIN_PASSWORD}` },
      })
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('eluvix_upstreams_configured_total');
    expect(body).toContain('eluvix_vram_evictions_total');
  });
});
