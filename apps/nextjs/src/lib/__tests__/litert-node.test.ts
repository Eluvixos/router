import { describe, it, expect } from 'vitest';
import type { Node, Edge } from '@xyflow/react';
import type { RouterConfig } from '@eluvixos/router-core';
import { compileGraph } from '../orchestration/compiler';
import { decompileConfigToGraph } from '../orchestration/decompiler';
import { analyzeGraphDiagnostics, applyDiagnosticFix } from '../orchestration/diagnostics';
import { getSemanticBaseRank } from '../orchestration/auto-layout';
import { KNOWN_NODE_TYPES } from '../layouts/types';
import { normalizeProbeUrl } from '../api-helpers';
import { diffRouterConfigs } from '../config-diff';

const litertNode: Node = {
  id: 'litert-1',
  type: 'litertNode',
  position: { x: 1300, y: 30 },
  data: {
    label: 'LiteRT-LM Engine',
    endpoint: 'http://127.0.0.1:9379',
    priority: 25,
    selectedModel: 'gemma-4-e4b',
    models: ['gemma-4-e4b', 'qwen4-35b-a3b'],
  },
};

describe('LiteRT-LM editor node (litertNode)', () => {
  it('is a known layout node type', () => {
    expect(KNOWN_NODE_TYPES.has('litertNode')).toBe(true);
  });

  it('compiles to a litert upstream with the default :9379 endpoint and tier-1 placement', () => {
    const bare: Node = {
      id: 'litert-bare',
      type: 'litertNode',
      position: { x: 0, y: 0 },
      data: {},
    };
    const result = compileGraph([bare], []);
    const upstream = result.rawRouterConfig.upstreams.find((u: any) => u.id === 'litert-bare');
    expect(upstream).toMatchObject({
      type: 'litert',
      name: 'LiteRT-LM Engine',
      endpoint: 'http://127.0.0.1:9379',
      priority: 25,
      tier: 'tier-1',
      costPer1kTokens: 0,
      models: ['*'],
    });
    expect(result.bifrostYaml).toContain('type: litert');
    expect(result.bifrostYaml).toContain('api_base: http://127.0.0.1:9379');
  });

  it('compiles the selected model and round-trips through the decompiler', () => {
    const switchyard: Node = {
      id: 'switchyard-1',
      type: 'switchyardNode',
      position: { x: 900, y: 100 },
      data: { strategy: 'cost-complexity' },
    };
    const edges: Edge[] = [
      { id: 'e-sw-litert', source: 'switchyard-1', sourceHandle: 'tier-1', target: 'litert-1' },
    ];
    const result = compileGraph([switchyard, structuredClone(litertNode)], edges);
    const upstream = result.rawRouterConfig.upstreams.find((u: any) => u.id === 'litert-1');
    expect(upstream.type).toBe('litert');
    expect(upstream.endpoint).toBe('http://127.0.0.1:9379');
    expect(upstream.models).toEqual(['gemma-4-e4b']);
    expect(upstream.tier).toBe('tier-1');

    const decompiled = decompileConfigToGraph(result.rawRouterConfig as RouterConfig);
    const node = decompiled.nodes.find((n) => n.id === 'litert-1');
    expect(node?.type).toBe('litertNode');
    expect((node?.data as any)?.endpoint).toBe('http://127.0.0.1:9379');

    // Recompiling the decompiled graph keeps the litert upstream identity.
    const recompiled = compileGraph(decompiled.nodes, decompiled.edges);
    const roundTripped = recompiled.rawRouterConfig.upstreams.find((u: any) => u.id === 'litert-1');
    expect(roundTripped.type).toBe('litert');
    expect(roundTripped.endpoint).toBe('http://127.0.0.1:9379');
  });

  it('decompiles a hand-written litert upstream config into a litertNode', () => {
    const config: RouterConfig = {
      egressPolicy: 'local-only',
      upstreams: [
        {
          id: 'local-litert',
          name: 'LiteRT-LM Engine',
          type: 'litert',
          endpoint: 'http://127.0.0.1:9379',
          priority: 25,
          models: ['gemma-4-e4b', '*'],
        },
      ],
    };
    const { nodes } = decompileConfigToGraph(config);
    const node = nodes.find((n) => n.id === 'local-litert');
    expect(node?.type).toBe('litertNode');
  });

  it('participates in diagnostics: port collision with another engine on :9379 heals by reassignment', () => {
    const ollamaOnLitertPort: Node = {
      id: 'ollama-1',
      type: 'ollamaNode',
      position: { x: 1300, y: 210 },
      data: { label: 'Ollama Engine', endpoint: 'http://127.0.0.1:9379', selectedModel: '*' },
    };
    const nodes = [structuredClone(litertNode), ollamaOnLitertPort];
    const report = analyzeGraphDiagnostics(nodes, []);
    const collision = report.diagnostics.find((d) => d.code === 'PORT_COLLISION');
    expect(collision).toBeDefined();
    expect(collision?.nodeIds).toEqual(expect.arrayContaining(['litert-1', 'ollama-1']));
    expect(report.portMap['localhost:9379']).toEqual(
      expect.arrayContaining(['litert-1', 'ollama-1'])
    );
    expect(report.perNodeVramGb['litert-1']).toBeGreaterThan(0);

    const healed = applyDiagnosticFix(nodes, [], collision!);
    const endpoints = healed.nodes.map((n) => String((n.data as any)?.endpoint));
    expect(new Set(endpoints).size).toBe(2);
  });

  it('sits at the upstream rank (4) in auto-layout', () => {
    expect(getSemanticBaseRank(structuredClone(litertNode), [])).toBe(4);
  });

  it('probes health via /v1/models like sibling OpenAI-compatible engines', () => {
    expect(normalizeProbeUrl('http://127.0.0.1:9379', 'litert')).toBe(
      'http://127.0.0.1:9379/v1/models'
    );
    expect(normalizeProbeUrl('http://127.0.0.1:9379/v1', 'litert')).toBe(
      'http://127.0.0.1:9379/v1/models'
    );
  });

  it('shows up in config diffs as an added upstream', () => {
    const current: RouterConfig = { egressPolicy: 'local-only', upstreams: [] };
    const next: RouterConfig = {
      egressPolicy: 'local-only',
      upstreams: [
        {
          id: 'local-litert',
          name: 'LiteRT-LM Engine',
          type: 'litert',
          endpoint: 'http://127.0.0.1:9379',
          priority: 25,
          models: ['gemma-4-e4b', '*'],
        },
      ],
    };
    const diff = diffRouterConfigs(current, next);
    expect(diff.isEmpty).toBe(false);
    expect(diff.added.map((u) => u.id)).toEqual(['local-litert']);
    expect(diff.added[0].type).toBe('litert');
  });
});
