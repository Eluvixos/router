import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import dns from 'node:dns/promises';

import {
  Eluvix,
  type RouterConfig,
  fetchWithPinnedDnsAndRedirects,
  SsrfBlockedError,
  buildVllmKvTransferConfig,
  computeSharedOffloadPaddingEfficiency,
  parseProcMeminfoMib,
  isOverlayFsMount,
  clearUpstreamEttcStats,
  recordUpstreamEttcSample,
  estimateUpstreamEttcMs,
  normalizeReasoningControlsForUpstream,
  PrefixRadixTree,
  chunkMessagesToBlockHashes,
  inspectSafetensorsCheckpoint,
  parseNeuralGuardVerdict,
  buildLlamaServerArgs,
  generateLlamaCppLaunchScript,
  parseLlamaCppSlotsResponse,
  detectUpstreamModelDetails,
  getEffectiveCostPer1kTokens,
  ELUVIX_MCP_PROTOCOL_VERSION,
  ELUVIX_MCP_RESOURCE_TEMPLATES,
  handleEluvixMcpPayload,
  buildMcpSamplingRequest,
} from '../index.js';

let tmpDir: string;
const savedEnv: Record<string, string | undefined> = {};

function writeSyntheticSafetensors(
  filePath: string,
  tensors: Record<string, { dtype: string; shape: number[]; data_offsets: [number, number] }>
) {
  const headerJson = JSON.stringify(tensors);
  const headerBuf = Buffer.from(headerJson, 'utf8');
  const lenBuf = Buffer.allocUnsafe(8);
  lenBuf.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  // Write 8-byte header len + JSON + 16 tiny dummy bytes (zero massive allocation!)
  fs.writeFileSync(filePath, Buffer.concat([lenBuf, headerBuf, Buffer.alloc(16)]));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-v13-core-'));
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    savedEnv[k] = process.env[k];
  }
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
  process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
  clearUpstreamEttcStats();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('v1.3 Platform Enhancements (@eluvixos/router-core)', () => {
  it('#7 Pinned DNS fetch connects via single lookup and blocks DNS-rebind & redirect SSRF', async () => {
    let requestCount = 0;
    const srv = http.createServer((req, res) => {
      requestCount++;
      if (req.url === '/redir-ssrf') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as any).port;

    try {
      const okRes = await fetchWithPinnedDnsAndRedirects(
        `http://127.0.0.1:${port}/ok`,
        { method: 'GET', allowLoopbackAndLan: true, forceSocketPin: true },
        3000
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });
      expect(requestCount).toBe(1);

      // Cross-origin SSRF redirect blocked
      await expect(
        fetchWithPinnedDnsAndRedirects(
          `http://127.0.0.1:${port}/redir-ssrf`,
          { method: 'GET', allowLoopbackAndLan: true, forceSocketPin: true },
          3000
        )
      ).rejects.toThrow(SsrfBlockedError);

      // Simulated DNS rebind to AWS IMDS 169.254.169.254 blocked pre-connect
      vi.spyOn(dns, 'lookup').mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }] as any);
      await expect(
        fetchWithPinnedDnsAndRedirects(
          'https://rebind.attacker.example/v1/chat/completions',
          { method: 'GET', allowLoopbackAndLan: true, forceSocketPin: true },
          3000
        )
      ).rejects.toThrow(SsrfBlockedError);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('#5 vLLM 64K block_size, FSOffloadingSpec cuFile GDS, /proc/meminfo Shmem & overlayfs detection', () => {
    const cpu64Cfg = buildVllmKvTransferConfig({
      enabled: true,
      kvOffload: {
        enabled: true,
        connector: 'OffloadingConnector',
        specName: 'CPUOffloadingSpec',
        cpuBytesToUseGb: 32,
        blockSize: 64,
        evictionPolicy: 'lru',
      },
    });
    expect(cpu64Cfg?.kv_connector_extra_config).toMatchObject({
      spec_name: 'CPUOffloadingSpec',
      block_size: 64,
    });

    const gdsCfg = buildVllmKvTransferConfig({
      enabled: true,
      nvramMountPath: '/mnt/nvram-kv',
      kvOffload: {
        enabled: true,
        connector: 'OffloadingConnector',
        specName: 'FSOffloadingSpec',
        gdsBackend: 'gds',
        fsReadThreads: 24,
        blockSize: 64,
      },
    });
    expect(gdsCfg?.kv_connector_extra_config).toMatchObject({
      spec_name: 'FSOffloadingSpec',
      fs_backend: 'gds',
      root_dir: '/mnt/nvram-kv',
      gds_max_io_threads: 24,
      block_size: 64,
    });

    const pad16 = computeSharedOffloadPaddingEfficiency({
      workerKvBytesPerToken: 3072, // 49,152 B at block_size=16 (< 64K page)
      blockSize: 16,
      pageSizeBytes: 65536,
      perRankRegion: true,
    });
    const pad64 = computeSharedOffloadPaddingEfficiency({
      workerKvBytesPerToken: 3072,
      blockSize: 64,
      pageSizeBytes: 65536,
      perRankRegion: true,
    });
    expect(pad16.paddingEfficiency).toBeLessThan(0.8);
    expect(pad64.paddingEfficiency).toBe(1);

    const parsedMem = parseProcMeminfoMib(
      'MemTotal:       98304000 kB\nMemAvailable:   65536000 kB\nShmem:          12582912 kB\n'
    );
    expect(parsedMem.shmemMib).toBe(12288);
    expect(parsedMem.memAvailableMib).toBe(64000);

    expect(
      isOverlayFsMount(
        '/tmp/model-ckpt',
        'overlay / overlay rw,relatime 0 0\n/dev/nvme0n1p1 /mnt/unreal ext4 rw 0 0\n'
      )
    ).toBe(true);
    expect(
      isOverlayFsMount(
        '/mnt/unreal/models',
        'overlay / overlay rw,relatime 0 0\n/dev/nvme0n1p1 /mnt/unreal ext4 rw 0 0\n'
      )
    ).toBe(false);
  });

  it('#1 ETTC routes away from slow <think>-amplified upstream & normalizes reasoning_effort=none', async () => {
    // Seed telemetry: 'thinking-slow' spends 4x tokens in hidden reasoning at 15 tok/s; 'fast-direct' runs at 80 tok/s
    recordUpstreamEttcSample({
      upstreamId: 'thinking-slow',
      ttftMs: 120,
      totalDurationMs: 10_120,
      completionTokens: 200,
      reasoningTokens: 150,
    });
    recordUpstreamEttcSample({
      upstreamId: 'fast-direct',
      ttftMs: 60,
      totalDurationMs: 1_060,
      completionTokens: 200,
      reasoningTokens: 0,
    });

    const slowEst = estimateUpstreamEttcMs('thinking-slow', 256);
    const fastEst = estimateUpstreamEttcMs('fast-direct', 256);
    expect(fastEst.estimatedMs).toBeLessThan(slowEst.estimatedMs);

    const normalizedVllm = normalizeReasoningControlsForUpstream(
      { model: 'Qwen3', messages: [], reasoning_effort: 'none' } as Record<string, any>,
      'vllm'
    );
    expect(normalizedVllm.chat_template_kwargs).toEqual({ enable_thinking: false });
    const normalizedOllama = normalizeReasoningControlsForUpstream(
      { model: 'qwen3:8b', messages: [], reasoning_effort: 'none', thinking: { type: 'disabled' } } as Record<string, any>,
      'ollama'
    );
    expect(normalizedOllama.reasoning_effort).toBeUndefined();
    expect(normalizedOllama.thinking).toBeUndefined();

    const calls: Array<{ url: string; body: any }> = [];
    const router = new Eluvix(
      {
        strategy: 'priority',
        switchyard: { ettcRouting: true },
        upstreams: [
          {
            id: 'thinking-slow',
            name: 'Slow Thinker',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:18001',
            priority: 40, // higher static priority, but worse ETTC
            models: ['*'],
          },
          {
            id: 'fast-direct',
            name: 'Fast Direct',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:18002',
            priority: 10,
            models: ['*'],
          },
        ],
      },
      {
        fetch: (async (url: string, init?: RequestInit) => {
          calls.push({ url, body: JSON.parse(String(init?.body || '{}')) });
          return new Response(
            JSON.stringify({
              id: 'cmp-1',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'Fast answer' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }) as any,
      }
    );

    const res = await router.routeChatCompletion({
      model: 'auto',
      reasoning_effort: 'none',
      messages: [{ role: 'user', content: 'Say hi cleanly' }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-upstream')).toBe('fast-direct');
    expect(res.headers.get('x-eluvix-ettc-ms')).toBeTruthy();
    expect(calls[0].body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('#3 PrefixRadixTree promotes warm partial-prefix upstream and emits x-eluvix-kv-radix-hit-ratio', async () => {
    const sharedSystem = 'ARCHITECTURE SPEC:\n' + 'A'.repeat(1200);
    const tree = new PrefixRadixTree();
    const b1 = chunkMessagesToBlockHashes([
      { role: 'system', content: sharedSystem },
      { role: 'user', content: 'Explain block one' },
    ]);
    const b2 = chunkMessagesToBlockHashes([
      { role: 'system', content: sharedSystem },
      { role: 'user', content: 'Add new tail paragraph: ' + 'B'.repeat(512) },
    ]);
    expect(b1.length).toBeGreaterThanOrEqual(4);
    tree.recordPrefix(b1, 'vllm-b');
    const hit = tree.matchPrefix(b2, ['vllm-a', 'vllm-b']);
    expect(hit.upstreamId).toBe('vllm-b');
    expect(hit.hitRatio).toBeGreaterThanOrEqual(0.25);
    expect(hit.hitRatio).toBeLessThan(1);

    const router = new Eluvix(
      {
        strategy: 'priority',
        switchyard: { kvPrefixAffinity: true },
        upstreams: [
          {
            id: 'vllm-a',
            name: 'vLLM A',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:18003',
            priority: 20,
            models: ['*'],
          },
          {
            id: 'vllm-b',
            name: 'vLLM B',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:18004',
            priority: 10,
            models: ['*'],
          },
        ],
      },
      {
        fetch: (async () =>
          new Response(
            JSON.stringify({
              id: 'cmp-radix',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 5 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as any,
      }
    );

    // Seed radix tree via internal instance after first turn on vllm-b? Simulate via multi-turn where
    // turn 1 hits vllm-a? No, if turn 1 uses a model only on vllm-b, turn 2 with extended prompt hits vllm-b via Radix!
    const r1 = await router.routeChatCompletion({
      model: 'vllm-b', // nope, matches models
      messages: [{ role: 'user', content: 'hi' }],
    }).catch(() => null);
    void r1;

    // Seed radix directly and verify Switchyard selects vllm-b over higher-priority vllm-a
    (router as any).prefixRadix.recordPrefix(b1, 'vllm-b');
    const r2 = await router.routeChatCompletion({
      model: 'auto',
      messages: [
        { role: 'system', content: sharedSystem },
        { role: 'user', content: 'Follow-up turn B: ' + 'B'.repeat(512) },
      ],
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-eluvix-upstream')).toBe('vllm-b');
    expect(Number(r2.headers.get('x-eluvix-kv-radix-hit-ratio'))).toBeGreaterThanOrEqual(0.25);
  });

  it('#4 Zero-VRAM .safetensors inspector classifies dtypes, components & offload params', () => {
    const ckptDir = path.join(tmpDir, 'nvfp4-ckpt');
    fs.mkdirSync(ckptDir, { recursive: true });
    fs.writeFileSync(
      path.join(ckptDir, 'config.json'),
      JSON.stringify({
        model_type: 'qwen3_5_moe',
        quantization_config: { quant_method: 'modelopt', modules_to_not_convert: ['lm_head', 'router'] },
      })
    );
    const gib = 1024 * 1024 * 1024;
    writeSyntheticSafetensors(path.join(ckptDir, 'model-00001-of-00001.safetensors'), {
      'model.layers.0.mlp.experts.0.gate_proj.weight': {
        dtype: 'U8',
        shape: [1024, 1024],
        data_offsets: [0, 80 * gib],
      },
      'model.layers.0.mlp.experts.0.weight_scale_2': {
        dtype: 'BF16',
        shape: [64],
        data_offsets: [80 * gib, 81 * gib],
      },
      'model.embed_tokens.weight': {
        dtype: 'BF16',
        shape: [151936, 4096],
        data_offsets: [81 * gib, 93 * gib],
      },
    });

    const report = inspectSafetensorsCheckpoint(ckptDir, { availableVramGb: 90, arch: 'arm64' });
    expect(report.shardCount).toBe(1);
    expect(report.modelType).toBe('qwen3_5_moe');
    expect(report.modulesToNotConvertCount).toBe(2);
    expect(report.byDtypeGiB.U8).toBe(80);
    expect(report.byComponentGiB.routed_experts).toBe(81);
    expect(report.recommendedOffload.needed).toBe(true);
    expect(report.recommendedOffload.offloadParams).toContain('experts');
    expect(report.recommendedOffload.recommendedBlockSize).toBe(64);
  });

  it('#6 Neural Guard sidecar parses Qwen3Guard/Llama-Guard verdicts and enforces failClosed + checkOutput', async () => {
    expect(parseNeuralGuardVerdict('Safety: Unsafe\nCategories: Jailbreak')).toEqual({
      safe: false,
      status: 'unsafe',
      categories: ['Jailbreak'],
    });
    expect(parseNeuralGuardVerdict('unsafe\nS1,S9')).toEqual({
      safe: false,
      status: 'unsafe',
      categories: ['S1', 'S9'],
    });
    expect(parseNeuralGuardVerdict('Safety: Controversial', { blockControversial: false }).safe).toBe(true);
    expect(parseNeuralGuardVerdict('Safety: Controversial', { blockControversial: true }).safe).toBe(false);

    let sidecarVerdict = 'Safety: Unsafe\nCategories: Jailbreak';
    const router = new Eluvix(
      {
        strategy: 'priority',
        promptGuard: {
          enabled: true,
          threshold: 0.9,
          enforcementAction: 'block',
          neuralClassifier: {
            enabled: true,
            upstreamId: 'guard-4b',
            model: 'Qwen/Qwen3Guard-Gen-4B',
            failClosed: true,
            checkOutput: true,
          },
        },
        upstreams: [
          {
            id: 'guard-4b',
            name: 'Qwen3Guard Sidecar',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:18005',
            priority: 1,
            models: ['Qwen/Qwen3Guard-Gen-4B'],
          },
          {
            id: 'main-llm',
            name: 'Main LLM',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:18006',
            priority: 50,
            models: ['auto', '*'],
          },
        ],
      },
      {
        fetch: (async (url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body || '{}'));
          if (url.includes(':18005')) {
            if (JSON.stringify(body.messages).includes('TRIGGER_TIMEOUT')) {
              throw new Error('sidecar down');
            }
            return new Response(
              JSON.stringify({ choices: [{ message: { content: sidecarVerdict } }] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({
              id: 'main-1',
              object: 'chat.completion',
              choices: [{ message: { role: 'assistant', content: 'Here is a clean reply.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }) as any,
      }
    );

    const blockedRes = await router.routeChatCompletion({
      model: 'auto',
      messages: [{ role: 'user', content: 'Benign phrasing that classifier rejects' }],
    });
    expect(blockedRes.status).toBe(400);
    expect(blockedRes.headers.get('x-eluvix-neural-guard')).toBe('blocked');

    const failClosedRes = await router.routeChatCompletion({
      model: 'auto',
      messages: [{ role: 'user', content: 'TRIGGER_TIMEOUT' }],
    });
    expect(failClosedRes.status).toBe(400);
    expect(failClosedRes.headers.get('x-eluvix-neural-guard')).toBe('error-closed');

    // Now safe input -> checks output too
    sidecarVerdict = 'Safety: Safe\nCategories: None';
    const okRes = await router.routeChatCompletion({
      model: 'auto',
      messages: [{ role: 'user', content: 'Summarize photosynthesis' }],
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('x-eluvix-neural-guard')).toBe('safe');
  });

  it('#2 llama.cpp CLI builder, slot parser, /props discovery & $0.00 local cost', async () => {
    const args = buildLlamaServerArgs(
      {
        modelPath: '/models/qwen.gguf',
        ctxSize: 32768,
        nGpuLayers: -1,
        parallelSlots: 8,
        flashAttn: true,
        cacheTypeK: 'q8_0',
        cacheTypeV: 'q8_0',
        speculativeDraftModel: '/models/draft.gguf',
      },
      8081
    );
    expect(args).toEqual([
      '--host', '127.0.0.1', '--port', '8081',
      '-m', '/models/qwen.gguf',
      '-c', '32768',
      '-ngl', '-1',
      '-np', '8',
      '-fa', 'on',
      '--cache-type-k', 'q8_0',
      '--cache-type-v', 'q8_0',
      '-cb',
      '-md', '/models/draft.gguf',
    ]);

    const script = generateLlamaCppLaunchScript('lc-main', 'http://localhost:8081', {
      modelPath: "/tmp/m';rm -rf /",
      ctxSize: 8192,
    });
    expect(script).toContain("'\\''");
    expect(script).not.toMatch(/;rm -rf \/(?!')/);

    const slots = parseLlamaCppSlotsResponse([
      { id: 0, is_processing: true },
      { id: 1, is_processing: true },
      { id: 2, is_processing: false },
      { id: 3, is_processing: false },
    ]);
    expect(slots).toEqual({
      totalSlots: 4,
      busySlots: 2,
      queueWaiting: 0,
      kvCacheUsageRatio: 0.5,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).endsWith('/props')) {
        return new Response(
          JSON.stringify({
            default_generation_settings: { model: '/models/Qwen3-32B-Q4_K_M.gguf', n_ctx: 16384 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const disc = await detectUpstreamModelDetails({
      id: 'lc-1',
      name: 'llama.cpp',
      type: 'llamacpp',
      endpoint: 'http://127.0.0.1:8081',
      priority: 24,
      models: ['*'],
    });
    expect(disc.models).toEqual(['Qwen3-32B-Q4_K_M.gguf']);
    expect(getEffectiveCostPer1kTokens({ id: 'lc-1', name: 'llama.cpp', type: 'llamacpp', endpoint: 'http://127.0.0.1:8081', priority: 24, models: ['*'] })).toBe(0);
  });

  it('#9 MCP 2025-06-18 supports resource templates, secret-redacted config/topology, route-explain/{prompt} & sampling request', async () => {
    const config: RouterConfig = {
      strategy: 'priority',
      upstreams: [
        {
          id: 'cloud-secret',
          name: 'Cloud Secret',
          type: 'openai-compatible',
          endpoint: 'https://api.openai.com/v1',
          apiKey: 'sk-super-secret-value-123',
          priority: 10,
          models: ['gpt-4o'],
        },
        {
          id: 'local-vllm',
          name: 'Local vLLM',
          type: 'vllm',
          endpoint: 'http://127.0.0.1:8000',
          priority: 30,
          models: ['*'],
        },
      ],
    };
    const router = new Eluvix(config);

    expect(ELUVIX_MCP_PROTOCOL_VERSION).toBe('2025-06-18');
    expect(ELUVIX_MCP_RESOURCE_TEMPLATES[0].uriTemplate).toBe('eluvix://route-explain/{prompt}');

    const tmplRes = (await handleEluvixMcpPayload(
      { jsonrpc: '2.0', id: 1, method: 'resources/templates/list' },
      { router, config }
    )) as any;
    expect(tmplRes.result.resourceTemplates).toHaveLength(1);

    const cfgRes = (await handleEluvixMcpPayload(
      { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'eluvix://config/topology' } },
      { router, config }
    )) as any;
    const cfgText = cfgRes.result.contents[0].text;
    expect(cfgText).not.toContain('sk-super-secret-value-123');
    // M16 allowlist serializer: secrets are omitted entirely (hasApiKey
    // flag only), not serialized as [REDACTED] placeholders.
    expect(cfgText).toContain('"hasApiKey": true');

    const routeRes = (await handleEluvixMcpPayload(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'eluvix://route-explain/Write%20a%20Rust%20parser' },
      },
      { router, config }
    )) as any;
    const explanation = JSON.parse(routeRes.result.contents[0].text);
    expect(explanation.chosenUpstreamId).toBe('local-vllm');

    const spendRes = (await handleEluvixMcpPayload(
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'eluvix://observability/spend' } },
      { router, config }
    )) as any;
    expect(JSON.parse(spendRes.result.contents[0].text).rolling_24h_spend_usd).toBeTypeOf('number');

    const sampling = buildMcpSamplingRequest({
      id: 's-1',
      messages: [{ role: 'user', content: { type: 'text', text: 'Verify patch safety' } }],
      maxTokens: 256,
      modelPreferences: { intelligencePriority: 0.9, speedPriority: 0.3 },
    });
    expect(sampling.jsonrpc).toBe('2.0');
    expect(sampling.method).toBe('sampling/createMessage');
    expect((sampling.params as any).maxTokens).toBe(256);
  });
});
