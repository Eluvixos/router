import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearApiKeysCache,
  clearVllmRecipesCache,
  createNamedApiKey,
} from '@eluvixos/router-core';
import { GET as getVllmRecipes } from '@/app/api/v1/vllm/recipes/route';
import { POST as resolveVllmRecipeRoute } from '@/app/api/v1/vllm/recipes/resolve/route';
import { compileGraph } from '@/lib/orchestration/compiler';
import { decompileConfigToGraph } from '@/lib/orchestration/decompiler';
import { analyzeGraphDiagnostics } from '@/lib/orchestration/diagnostics';
import { diffRouterConfigs } from '@/lib/config-diff';

describe('Next.js vLLM Recipes Integration (API routes, Compiler, Decompiler, Diagnostics, Diff)', () => {
  let tmpConfigDir: string;
  let tmpDataDir: string;
  let prevXdgConfig: string | undefined;
  let prevXdgData: string | undefined;

  beforeEach(() => {
    prevXdgConfig = process.env.XDG_CONFIG_HOME;
    prevXdgData = process.env.XDG_DATA_HOME;
    tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-recipes-cfg-'));
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-recipes-data-'));
    process.env.XDG_CONFIG_HOME = tmpConfigDir;
    process.env.XDG_DATA_HOME = tmpDataDir;
    clearApiKeysCache();
    clearVllmRecipesCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearVllmRecipesCache();
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    fs.rmSync(tmpConfigDir, { recursive: true, force: true });
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  function mockRecipesUpstreamFetch() {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://recipes.vllm.ai/models.json') {
        return new Response(
          JSON.stringify([
            { hf_id: 'Qwen/Qwen3-32B', title: 'Qwen3-32B', provider: 'Qwen', url: '/Qwen/Qwen3-32B', json: '/Qwen/Qwen3-32B.json' },
            { hf_id: 'Qwen/Qwen3-8B', title: 'Qwen3-8B', provider: 'Qwen', url: '/Qwen/Qwen3-8B', json: '/Qwen/Qwen3-8B.json' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://recipes.vllm.ai/taxonomy.json') {
        return new Response(
          JSON.stringify({
            hardware_profiles: { rtx_4090: { brand: 'NVIDIA', display_name: 'RTX 4090', gpu_count: 1, vram_gb: 24 } },
            model_hubs: { huggingface: { label: 'Hugging Face' } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://recipes.vllm.ai/strategies.json') {
        return new Response(
          JSON.stringify({
            single_node_tp: { name: 'single_node_tp', deploy_type: 'single_node', display_name: 'Tensor Parallel' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://recipes.vllm.ai/Qwen/Qwen3-32B.json') {
        return new Response(
          JSON.stringify({
            hf_id: 'Qwen/Qwen3-32B',
            meta: { title: 'Qwen3-32B', provider: 'Qwen', description: 'Dense', tasks: ['text'], hardware: { rtx_4090: 'verified' } },
            model: { min_vllm_version: '0.8.5', context_length: 40960 },
            variants: {
              awq: { model_id: 'Qwen/Qwen3-32B-AWQ', precision: 'int4', vram_minimum_gb: 20 },
            },
            features: { reasoning: { description: 'Reasoning parser', args: ['--reasoning-parser', 'qwen3'] } },
            opt_in_features: [],
            recommended_command: { by_hardware: { rtx_4090: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.startsWith('https://recipes.vllm.ai/Qwen/Qwen3-32B.json?')) {
        return new Response(
          JSON.stringify({
            hf_id: 'Qwen/Qwen3-32B',
            hardware: 'rtx_4090',
            strategy: 'single_node_tp',
            variant: 'awq',
            deploy_type: 'single_node',
            docker_image: 'vllm/vllm-openai:latest',
            command: 'vllm serve Qwen/Qwen3-32B-AWQ --quantization awq --reasoning-parser qwen3',
            argv: ['vllm', 'serve', 'Qwen/Qwen3-32B-AWQ', '--quantization', 'awq', '--reasoning-parser', 'qwen3'],
            docker_argv: ['docker', 'run', 'vllm/vllm-openai:latest', 'Qwen/Qwen3-32B-AWQ', '--quantization', 'awq', '--reasoning-parser', 'qwen3'],
            selection: { hardware: 'rtx_4090', variant: 'awq', strategy: 'single_node_tp', features: ['reasoning'] },
            page_url: 'https://recipes.vllm.ai/Qwen/Qwen3-32B?hardware=rtx_4090&variant=awq',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    });
  }

  it('enforces auth, validates hfId, searches catalog, and resolves launch scripts + compose override via API routes', async () => {
    const apiKey = createNamedApiKey({ label: 'Recipes Key', userId: 'u1', role: 'admin' }).key;
    mockRecipesUpstreamFetch();

    // Unauthenticated rejected
    const unauthRes = await getVllmRecipes(new Request('http://127.0.0.1:3588/api/v1/vllm/recipes'));
    expect(unauthRes.status).toBe(401);

    // Invalid hfId rejected with 400
    const badHfRes = await getVllmRecipes(
      new Request('http://127.0.0.1:3588/api/v1/vllm/recipes?hfId=../../etc/passwd', {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
    );
    expect(badHfRes.status).toBe(400);

    // Catalog search + taxonomy
    const listRes = await getVllmRecipes(
      new Request('http://127.0.0.1:3588/api/v1/vllm/recipes?q=qwen&includeTaxonomy=1', {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.success).toBe(true);
    expect(listJson.total).toBe(2);
    expect(listJson.taxonomy.hardwareProfiles.rtx_4090).toBeDefined();
    expect(listJson.recommendedHardware).toBeDefined();

    // Per-model metadata
    const metaRes = await getVllmRecipes(
      new Request('http://127.0.0.1:3588/api/v1/vllm/recipes?hfId=Qwen/Qwen3-32B', {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
    );
    expect(metaRes.status).toBe(200);
    const metaJson = await metaRes.json();
    expect(metaJson.recipe.variants.awq.vram_minimum_gb).toBe(20);

    // POST resolve
    const resolveRes = await resolveVllmRecipeRoute(
      new Request('http://127.0.0.1:3588/api/v1/vllm/recipes/resolve', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          hfId: 'Qwen/Qwen3-32B',
          hardware: 'rtx_4090',
          variant: 'awq',
          features: ['reasoning'],
          port: 8000,
        }),
      })
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = await resolveRes.json();
    expect(resolveJson.success).toBe(true);
    expect(resolveJson.recipe.modelId).toBe('Qwen/Qwen3-32B-AWQ');
    expect(resolveJson.launchScript).toContain("'serve'");
    expect(resolveJson.composeOverrideYaml).toContain('build: !reset null');
    expect(resolveJson.composeOverrideYaml).toContain('"Qwen/Qwen3-32B-AWQ"');
  });

  it('compiles, decompiles, diagnoses, and diffs vllmRecipe while keeping non-recipe graphs unchanged', () => {
    const recipe = {
      hfId: 'Qwen/Qwen3-32B',
      modelId: 'Qwen/Qwen3-32B-AWQ',
      hardware: 'rtx_4090',
      variant: 'awq',
      strategy: 'single_node_tp',
      dockerImage: 'vllm/vllm-openai:latest',
      argv: ['vllm', 'serve', 'Qwen/Qwen3-32B-AWQ', '--quantization', 'awq'],
      vramMinimumGb: 20,
      applyToCompose: true,
      adjusted: [{ param: 'hardware', requested: 'rtx_3090', used: 'rtx_4090', reason: 'mapped closest 24GB profile' }],
    };

    const compiledWithRecipe = compileGraph(
      [
        { id: 'sw-1', type: 'switchyardNode', position: { x: 0, y: 0 }, data: {} },
        {
          id: 'vllm-1',
          type: 'vllmNode',
          position: { x: 400, y: 0 },
          data: { endpoint: 'http://localhost:8000', vllmRecipe: recipe },
        },
      ],
      [{ id: 'e1', source: 'sw-1', target: 'vllm-1', sourceHandle: 'tier-1' } as any]
    );

    expect(compiledWithRecipe.rawRouterConfig.upstreams[0].vllmRecipe).toEqual(recipe);
    expect(compiledWithRecipe.rawRouterConfig.upstreams[0].models).toEqual(['Qwen/Qwen3-32B-AWQ']);
    expect(compiledWithRecipe.vllmRecipeSetup).toContain('Qwen/Qwen3-32B-AWQ');
    expect(compiledWithRecipe.vllmComposeOverrideYaml).toContain('build: !reset null');

    // Non-recipe vllmNode omits recipe keys cleanly
    const compiledPlain = compileGraph(
      [
        { id: 'sw-1', type: 'switchyardNode', position: { x: 0, y: 0 }, data: {} },
        {
          id: 'vllm-1',
          type: 'vllmNode',
          position: { x: 400, y: 0 },
          data: { endpoint: 'http://localhost:8000' },
        },
      ],
      [{ id: 'e1', source: 'sw-1', target: 'vllm-1', sourceHandle: 'tier-1' } as any]
    );
    expect(compiledPlain.rawRouterConfig.upstreams[0].vllmRecipe).toBeUndefined();
    expect(compiledPlain.vllmRecipeSetup).toBeUndefined();
    expect(compiledPlain.vllmComposeOverrideYaml).toBeUndefined();

    // Round-trip decompile preserves vllmRecipe
    const decompiled = decompileConfigToGraph(compiledWithRecipe.rawRouterConfig);
    const vllmDecompiled = decompiled.nodes.find((n) => n.id === 'vllm-1');
    expect((vllmDecompiled?.data as any)?.vllmRecipe).toEqual(recipe);

    // Diagnostics uses recipe VRAM + surfaces adjustment warning
    const report = analyzeGraphDiagnostics(compiledWithRecipe ? decompiled.nodes : [], decompiled.edges, 24);
    expect(report.perNodeVramGb['vllm-1']).toBe(20);
    expect(report.diagnostics.some((d) => d.code === 'RECIPE_HARDWARE_ADJUSTED')).toBe(true);

    // Config diff detects vllmRecipe changes
    const diff = diffRouterConfigs(compiledPlain.rawRouterConfig, compiledWithRecipe.rawRouterConfig);
    expect(diff.changed.some((c) => c.fields.includes('vllmRecipe'))).toBe(true);
  });
});
