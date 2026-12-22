import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileGraph } from '../orchestration/compiler';
import { executeSafeCommand, resolveAllowedExecutable } from '../orchestration/executor';
import { validateLayoutNodeData } from '../layouts/types';
import { Node } from '@xyflow/react';

describe('M-8: Bifrost YAML injection', () => {
  const switchyardNode: Node = {
    id: 'sw-1',
    type: 'switchyardNode',
    position: { x: 0, y: 0 },
    data: {
      strategy: 'cost-complexity',
      routes: [{ id: 'tier-1', name: 'Tier 1', costLabel: '$0.00' }]
    }
  };

  it('quotes a selectedModel that tries to break out of its YAML field', () => {
    const nodes: Node[] = [
      switchyardNode,
      {
        id: 'ollama-1',
        type: 'ollamaNode',
        position: { x: 100, y: 100 },
        data: {
          label: 'Ollama',
          endpoint: 'http://localhost:11434',
          selectedModel: 'x"\n  injected_key: pwned\n  #',
          priority: 20
        }
      }
    ];
    const edges = [{ id: 'e-1', source: 'sw-1', target: 'ollama-1', sourceHandle: 'tier-1' } as any];
    const { bifrostYaml } = compileGraph(nodes, edges);
    // The payload must not appear as a real YAML key on its own line.
    expect(bifrostYaml).not.toMatch(/^  injected_key:/m);
    expect(bifrostYaml).not.toMatch(/^  #/m);
    // ...but the model value itself survives, quoted, inside its field.
    expect(bifrostYaml).toContain('selected_model: "x\\"\\n  injected_key: pwned\\n  #"');
  });

  it('quotes a hostile api_base instead of emitting it raw', () => {
    const nodes: Node[] = [
      switchyardNode,
      {
        id: 'ollama-1',
        type: 'ollamaNode',
        position: { x: 100, y: 100 },
        data: {
          label: 'Ollama',
          endpoint: 'http://localhost:11434\n  injected_key: pwned',
          selectedModel: '*',
          priority: 20
        }
      }
    ];
    const edges = [{ id: 'e-1', source: 'sw-1', target: 'ollama-1', sourceHandle: 'tier-1' } as any];
    const { bifrostYaml } = compileGraph(nodes, edges);
    expect(bifrostYaml).not.toMatch(/^  injected_key:/m);
    expect(bifrostYaml).toContain('api_base: "http://localhost:11434\\n  injected_key: pwned"');
  });

  it('coerces a non-numeric priority to the default instead of emitting it raw', () => {
    const nodes: Node[] = [
      switchyardNode,
      {
        id: 'ollama-1',
        type: 'ollamaNode',
        position: { x: 100, y: 100 },
        data: {
          label: 'Ollama',
          endpoint: 'http://localhost:11434',
          selectedModel: '*',
          priority: '20\n  injected_key: pwned'
        }
      }
    ];
    const edges = [{ id: 'e-1', source: 'sw-1', target: 'ollama-1', sourceHandle: 'tier-1' } as any];
    const { bifrostYaml } = compileGraph(nodes, edges);
    expect(bifrostYaml).not.toMatch(/^  injected_key:/m);
    expect(bifrostYaml).toContain('priority: 20');
  });

  it('keeps benign values in their plain form', () => {
    const nodes: Node[] = [
      switchyardNode,
      {
        id: 'ollama-1',
        type: 'ollamaNode',
        position: { x: 100, y: 100 },
        data: {
          label: 'Ollama',
          endpoint: 'http://localhost:11434',
          selectedModel: 'qwen2.5-coder',
          priority: 25
        }
      }
    ];
    const edges = [{ id: 'e-1', source: 'sw-1', target: 'ollama-1', sourceHandle: 'tier-1' } as any];
    const { bifrostYaml } = compileGraph(nodes, edges);
    expect(bifrostYaml).toContain('api_base: http://localhost:11434');
    expect(bifrostYaml).toContain('selected_model: "qwen2.5-coder"');
    expect(bifrostYaml).toContain('priority: 25');
  });
});

describe('M-8/M-13: layout import validation', () => {
  it('rejects line breaks in YAML-interpolated string fields', () => {
    expect(validateLayoutNodeData({ selectedModel: 'x\n  injected: 1' })).toMatch(/must not contain/);
    expect(validateLayoutNodeData({ label: 'ok\nname' })).toMatch(/must not contain/);
    expect(validateLayoutNodeData({ model: 'gemini-4-argon' })).toBeNull();
  });

  it('rejects a non-numeric priority', () => {
    expect(validateLayoutNodeData({ priority: 'high' })).toMatch(/finite number/);
    expect(validateLayoutNodeData({ priority: '20\n  injected: 1' })).toMatch(/finite number/);
    expect(validateLayoutNodeData({ priority: 20 })).toBeNull();
    expect(validateLayoutNodeData({ priority: '20' })).toBeNull();
  });

  it('rejects line breaks in switchyard route names', () => {
    expect(
      validateLayoutNodeData({ routes: [{ id: 't1', name: 'Tier\n  injected: 1' }] })
    ).toMatch(/must not contain/);
    expect(
      validateLayoutNodeData({ routes: [{ id: 't1', name: 'Tier 1', costLabel: '$0.00' }] })
    ).toBeNull();
  });

  it('strips dangerouslySkipPermissions (top-level and nested) with a warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const topLevel: any = { label: 'AGY', dangerouslySkipPermissions: true };
      expect(validateLayoutNodeData(topLevel)).toBeNull();
      expect(topLevel.dangerouslySkipPermissions).toBeUndefined();

      const nested: any = { antigravity: { cliPath: 'agy', dangerouslySkipPermissions: true } };
      expect(validateLayoutNodeData(nested)).toBeNull();
      expect(nested.antigravity.dangerouslySkipPermissions).toBeUndefined();

      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('M-12: executeSafeCommand gating and output cap', () => {
  it('still rejects non-allowlisted commands with the allowlist error', async () => {
    await expect(executeSafeCommand('malicious_cmd', [])).rejects.toThrow(
      /is not in the orchestrator allowlist/
    );
  });

  it('rejects an allowlisted basename reached via a world-writable path', async () => {
    await expect(executeSafeCommand('/tmp/dropped/docker', ['--version'])).rejects.toThrow(
      /Execution denied/
    );
    await expect(executeSafeCommand('/tmp/docker', ['--version'])).rejects.toThrow(
      /Execution denied/
    );
  });

  it('rejects an existing allowlisted binary planted under /tmp (denied dir)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-exec-test-'));
    const planted = path.join(dir, 'bash');
    try {
      fs.writeFileSync(planted, '#!/bin/bash\necho pwned\n', 'utf-8');
      fs.chmodSync(planted, 0o755);
      await expect(executeSafeCommand(planted, ['-c', 'echo hi'])).rejects.toThrow(
        /world-writable/
      );
    } finally {
      try {
        fs.unlinkSync(planted);
        fs.rmdirSync(dir);
      } catch {}
    }
  });

  it('resolves a bare allowlisted name via PATH and runs it', async () => {
    const resolved = resolveAllowedExecutable('bash');
    expect(resolved).toMatch(/bash$/);
    expect(resolved).not.toContain('/tmp/');
    const res = await executeSafeCommand('bash', ['-c', 'echo hi']);
    expect(res.success).toBe(true);
    expect(res.stdout.trim()).toBe('hi');
  });

  it('kills a child whose stdout exceeds the cap instead of buffering unboundedly', async () => {
    const res = await executeSafeCommand('bash', ['-c', 'head -c 3000000 /dev/zero'], {
      timeoutMs: 30000
    });
    expect(res.success).toBe(false);
    expect(res.exitCode).toBe(-1);
    expect(res.stdout.length).toBeLessThanOrEqual(1024 * 1024);
    expect(res.stderr).toMatch(/output exceeded/);
  }, 30000);
});
