// Harness² harness adapter tests. The stub runner below emulates the
// shipped assets/harness2-runner.py protocol (JSON spec on stdin →
// JSON-lines events on stdout) and records argv + env presence (never
// secret values) so tests can assert command construction, env
// scrubbing, and that the gateway key travels in the environment only.
//
// No live Harness²/OpenCode/Codex/Vertex is involved; nothing here calls
// the network. The spawn gate still applies: the stub runs as
// `node <script>` only under ELUVIX_ALLOW_TEST_AGENTS=1 (set by
// test-setup.ts), exactly like the fake Multica CLI.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Eluvix,
  forwardHarness2Harness,
  forwardHarnessRequest,
  resolveHarnessKind,
  resolveHarness2Config,
  runHarness2Runner,
  isLocalUpstream,
  buildChildEnv,
  type UpstreamConfig,
} from '../index.js';

const GATEWAY_KEY = 'elx_' + 'testkey123456';

const tmpDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-harness2-'));
  tmpDirs.push(dir);
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    savedEnv[k] = process.env[k];
    process.env[k] = path.join(dir, k === 'XDG_CONFIG_HOME' ? 'config' : 'data');
    fs.mkdirSync(process.env[k] as string, { recursive: true });
  }
});

afterEach(() => {
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'ADMIN_PASSWORD', 'NEXTAUTH_SECRET']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function mkTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-harness2-stub-'));
  tmpDirs.push(dir);
  return dir;
}

// Stub runner. Behaviour markers in the prompt: [[usage]] reports cost,
// [[error]] emits an error event, [[sleep]] spawns a grandchild sleeper
// (pid recorded) and sleeps — for timeout/abort process-group kills.
const STUB_RUNNER = `
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  const spec = JSON.parse(stdin);
  const record = {
    argv: process.argv.slice(1),
    spec,
    hasGatewayKey: typeof process.env.ELUVIX_API_KEY === 'string' && process.env.ELUVIX_API_KEY.length > 0,
    gatewayKeyLength: (process.env.ELUVIX_API_KEY || '').length,
    hasAdminPassword: typeof process.env.ADMIN_PASSWORD === 'string',
    hasNextAuthSecret: typeof process.env.NEXTAUTH_SECRET === 'string',
    solverEnv: process.env.HARNESS2_SOLVER_MODEL || null,
    hopsEnv: process.env.ELUVIX_HOPS || null,
    originEnv: process.env.ELUVIX_ORIGIN || null,
  };
  fs.mkdirSync(spec.runs_dir, { recursive: true });
  fs.writeFileSync(path.join(spec.runs_dir, 'record.json'), JSON.stringify(record), 'utf-8');
  const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
  emit({ type: 'started', run_id: spec.run_id });
  if (spec.prompt.includes('[[sleep]]')) {
    const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(spec.runs_dir, 'grandchild.pid'), String(grandchild.pid), 'utf-8');
    setTimeout(() => {}, 60000);
    return;
  }
  if (spec.prompt.includes('[[error]]')) {
    emit({ type: 'error', message: 'stub runner exploded' });
    process.exit(1);
  }
  // Emulate the real runs/ artifact layout the extraction reads.
  const summaryDir = path.join(spec.runs_dir, spec.run_id, 'eluvix-oc-agg' + spec.k, spec.run_id);
  fs.mkdirSync(summaryDir, { recursive: true });
  const summaryPath = path.join(summaryDir, 'summary.json');
  fs.writeFileSync(summaryPath, JSON.stringify({ status: 'ok' }), 'utf-8');
  emit({
    type: 'done',
    run_id: spec.run_id,
    status: 'ok',
    deliverable: 'THE DELIVERABLE TEXT',
    deliverable_files: ['answer.md'],
    chosen_label: 'agg1',
    summary_path: summaryPath,
    usage: spec.prompt.includes('[[usage]]') ? { cost_usd: 0.42 } : null,
  });
});
`;

function harness2Upstream(overrides: Partial<UpstreamConfig> = {}): UpstreamConfig {
  const dir = mkTmpDir();
  const script = path.join(dir, 'stub-runner.mjs');
  fs.writeFileSync(script, STUB_RUNNER, 'utf-8');
  return {
    id: 'harness2-test',
    name: 'Mock Harness2',
    type: 'harness',
    endpoint: 'harness2://deep',
    priority: 50,
    models: ['harness/harness2'],
    apiKey: GATEWAY_KEY,
    harness: {
      kind: 'harness2',
      approvals: 'surface',
      sessionMode: 'per-request',
      harness2: {
        home: dir,
        pythonPath: process.execPath,
        runnerPath: script,
        runsDir: path.join(dir, 'runs'),
        workspaceDir: path.join(dir, 'workspace'),
      },
    },
    ...overrides,
  } as UpstreamConfig;
}

function readRecord(upstream: UpstreamConfig): Record<string, any> {
  const runsDir = (upstream.harness as any).harness2.runsDir as string;
  return JSON.parse(fs.readFileSync(path.join(runsDir, 'record.json'), 'utf-8'));
}

function chatRequest(text: string, extra: Record<string, unknown> = {}) {
  return {
    model: 'harness/harness2',
    messages: [{ role: 'user' as const, content: text }],
    ...extra,
  };
}

describe('harness2 harness dispatch', () => {
  it('routes model harness/harness2 to the adapter and returns the deliverable', async () => {
    const upstream = harness2Upstream();
    expect(resolveHarnessKind(upstream)).toBe('harness2');
    expect(
      resolveHarnessKind({ ...upstream, harness: undefined, endpoint: 'harness2://deep' } as UpstreamConfig)
    ).toBe('harness2');
    const res = await forwardHarnessRequest(upstream, chatRequest('Write the report'), 60000);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-harness')).toBe('harness2');
    expect(res.headers.get('x-eluvix-harness2-run')).toMatch(/^h2-/);
    // Usage unknown is explicit when artifacts expose none.
    expect(res.headers.get('x-eluvix-harness2-usage')).toBe('unknown');
    const body = await res.json();
    expect(body.choices[0].message.content).toContain('THE DELIVERABLE TEXT');
    expect(body.choices[0].message.content).toContain('Harness² run h2-');
    expect(body.model).toBe('harness2/opencode');
  }, 20000);

  it('passes the job spec on stdin with defaults, key in env only, secrets scrubbed', async () => {
    savedEnv.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
    savedEnv.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET;
    process.env.ADMIN_PASSWORD = 'admin-secret-value';
    process.env.NEXTAUTH_SECRET = 'nextauth-secret-value';
    const upstream = harness2Upstream();
    const res = await forwardHarness2Harness(
      upstream,
      chatRequest('Do deep work'),
      60000,
      undefined,
      undefined,
      1
    );
    expect(res.status).toBe(200);
    const record = readRecord(upstream);
    // Spec: defaults applied (k=1, parallel, eluvix-routed solver).
    expect(record.spec.k).toBe(1);
    expect(record.spec.mode).toBe('parallel');
    expect(record.spec.executor).toBe('opencode');
    expect(record.spec.solver_model).toBe('eluvix/qwen2.5-coder');
    expect(record.spec.improver_model).toBe('eluvix/qwen2.5-coder');
    expect(record.spec.gateway_url).toBe('http://127.0.0.1:3588/api/v1');
    expect(record.spec.prompt).toContain('Do deep work');
    expect(record.spec.hops).toBe(2);
    // Key: in the child env, never in argv, never in the spec.
    expect(record.hasGatewayKey).toBe(true);
    expect(record.gatewayKeyLength).toBe(GATEWAY_KEY.length);
    expect(record.argv.join(' ')).not.toContain(GATEWAY_KEY);
    expect(JSON.stringify(record.spec)).not.toContain(GATEWAY_KEY);
    // Router secrets never reach the child.
    expect(record.hasAdminPassword).toBe(false);
    expect(record.hasNextAuthSecret).toBe(false);
    // Harness² env + hop forwarding.
    expect(record.solverEnv).toBe('eluvix/qwen2.5-coder');
    expect(record.hopsEnv).toBe('2');
    expect(record.originEnv).toBe('harness');
    // buildChildEnv alone never carries the key (single injection point).
    expect(buildChildEnv().ELUVIX_API_KEY).toBeUndefined();
  }, 20000);

  it('reports usage as reported when artifacts expose cost', async () => {
    const upstream = harness2Upstream();
    const res = await forwardHarness2Harness(upstream, chatRequest('Work [[usage]]'), 60000);
    expect(res.headers.get('x-eluvix-harness2-usage')).toBe('reported');
  }, 20000);

  it('streams the deliverable as a single delta chunk', async () => {
    const upstream = harness2Upstream();
    const res = await forwardHarness2Harness(
      upstream,
      chatRequest('Stream it', { stream: true }),
      60000
    );
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('THE DELIVERABLE TEXT');
    expect(text).toContain('data: [DONE]');
  }, 20000);

  it('surfaces runner error events as dispatch failures', async () => {
    const upstream = harness2Upstream();
    await expect(
      forwardHarness2Harness(upstream, chatRequest('Boom [[error]]'), 60000)
    ).rejects.toThrow('stub runner exploded');
  }, 20000);
});

describe('harness2 refusals', () => {
  it('approval policy never refuses dispatch without spawning', async () => {
    const upstream = harness2Upstream();
    (upstream.harness as any).approvals = 'never';
    await expect(forwardHarness2Harness(upstream, chatRequest('Work'), 60000)).rejects.toThrow(
      'approval policy "never"'
    );
    const runsDir = (upstream.harness as any).harness2.runsDir as string;
    expect(fs.existsSync(path.join(runsDir, 'record.json'))).toBe(false);
  });

  it('tool-bearing requests are refused, not silently stripped', async () => {
    const upstream = harness2Upstream();
    await expect(
      forwardHarness2Harness(
        upstream,
        chatRequest('Work', {
          tools: [{ type: 'function', function: { name: 'read_file' } }],
        }),
        60000
      )
    ).rejects.toThrow('does not support client tool calling');
  });

  it('runHarness2Runner refuses a non-allowlisted interpreter at the spawn boundary', () => {
    const upstream = harness2Upstream();
    const h2 = (upstream.harness as any).harness2;
    expect(() =>
      runHarness2Runner('/bin/sh', h2.runnerPath, {}, buildChildEnv(), 800)
    ).toThrow(/not an authorized CLI binary/);
    expect(() =>
      runHarness2Runner(process.execPath, path.join(h2.runsDir, 'missing-runner.py'), {}, buildChildEnv(), 800)
    ).toThrow(/runner script not found/);
  });

  it('requires a chat-scoped elx_ gateway key', async () => {
    const noKey = harness2Upstream({ apiKey: undefined });
    await expect(forwardHarness2Harness(noKey, chatRequest('Work'), 60000)).rejects.toThrow(
      'chat-scoped, spend-capped elx_ key'
    );
    const wrongKey = harness2Upstream({ apiKey: 'sk-vendor-key' });
    await expect(forwardHarness2Harness(wrongKey, chatRequest('Work'), 60000)).rejects.toThrow(
      'does not look like one'
    );
  });
});

describe('harness2 config validation', () => {
  function withHarness2(h2: Record<string, unknown>): UpstreamConfig {
    const upstream = harness2Upstream();
    (upstream.harness as any).harness2 = {
      ...(upstream.harness as any).harness2,
      ...h2,
    };
    return upstream;
  }

  it('enforces k bounds 1–5', async () => {
    await expect(resolveHarness2Config(withHarness2({ k: 0 }))).rejects.toThrow('k (recursion budget)');
    await expect(resolveHarness2Config(withHarness2({ k: 6 }))).rejects.toThrow('k (recursion budget)');
    await expect(resolveHarness2Config(withHarness2({ k: 2.5 }))).rejects.toThrow('k (recursion budget)');
    expect((await resolveHarness2Config(withHarness2({ k: 5 }))).k).toBe(5);
    expect((await resolveHarness2Config(withHarness2({}))).k).toBe(1);
  });

  it('enforces mode, executor, and timeout bounds', async () => {
    await expect(resolveHarness2Config(withHarness2({ mode: 'both' }))).rejects.toThrow('mode must be');
    expect((await resolveHarness2Config(withHarness2({ mode: 'sequential' }))).mode).toBe('sequential');
    await expect(resolveHarness2Config(withHarness2({ executor: 'claude' }))).rejects.toThrow(
      'executor must be'
    );
    await expect(resolveHarness2Config(withHarness2({ timeoutMs: 1000 }))).rejects.toThrow('timeoutMs must be');
    await expect(
      resolveHarness2Config(withHarness2({ timeoutMs: 5 * 60 * 60 * 1000 }))
    ).rejects.toThrow('timeoutMs must be');
    expect((await resolveHarness2Config(withHarness2({}))).timeoutMs).toBe(30 * 60 * 1000);
  });

  it('requires provider/model solver syntax and SSRF-validates the gateway URL', async () => {
    await expect(
      resolveHarness2Config(withHarness2({ solverModel: 'qwen2.5-coder' }))
    ).rejects.toThrow('provider/model syntax');
    await expect(
      resolveHarness2Config(withHarness2({ gatewayUrl: 'http://169.254.169.254/latest' }))
    ).rejects.toThrow('SSRF guard');
    const cfg = await resolveHarness2Config(
      withHarness2({ executor: 'codex', solverModel: 'eluvix/qwen2.5-coder' })
    );
    expect(cfg.codexModel).toBe('qwen2.5-coder');
    // Trailing slashes are stripped (loop, not a backtracking regex).
    const slashed = await resolveHarness2Config(
      withHarness2({ gatewayUrl: 'http://127.0.0.1:3588/api/v1////' })
    );
    expect(slashed.gatewayUrl).toBe('http://127.0.0.1:3588/api/v1');
  });
});

describe('harness2 locality (cloud by default, fail closed)', () => {
  it('is not local without an explicit operator assertion', () => {
    const upstream = harness2Upstream();
    expect(isLocalUpstream(upstream)).toBe(false);
    // An embedded flag or loopback gateway URL never derives locality.
    expect(
      isLocalUpstream({
        ...upstream,
        harness: { ...(upstream.harness as any), embedded: true },
      } as UpstreamConfig)
    ).toBe(false);
    expect(
      isLocalUpstream({ ...upstream, endpoint: 'http://localhost:3588' } as UpstreamConfig)
    ).toBe(false);
    // The operator assertion is the only way in.
    expect(
      isLocalUpstream({
        ...upstream,
        harness: { ...(upstream.harness as any), providerIsLocal: true },
      } as UpstreamConfig)
    ).toBe(true);
    // Explicit false wins.
    expect(
      isLocalUpstream({
        ...upstream,
        harness: { ...(upstream.harness as any), providerIsLocal: false },
      } as UpstreamConfig)
    ).toBe(false);
  });

  it('local-only egress excludes an unasserted harness2 node, admits an asserted one', () => {
    const lemonade: UpstreamConfig = {
      id: 'local-lemonade',
      name: 'Lemonade Router',
      type: 'lemonade',
      endpoint: 'http://localhost:13305',
      priority: 25,
      models: ['llama3.2-1b-FLM', '*'],
      maxComplexityScore: 3,
    } as UpstreamConfig;
    const deep = harness2Upstream();
    deep.id = 'harness2-deep';
    deep.models = ['harness/harness2', '*'];
    (deep as any).maxComplexityScore = 4;

    const router = new Eluvix({
      strategy: 'cost-complexity',
      egressPolicy: 'local-only',
      upstreams: [structuredClone(lemonade), structuredClone(deep)],
    });
    const explanation = router.explainRoute({
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
    });
    const egressStep = explanation.steps.find(s => s.stage === 'egress-policy');
    expect(egressStep?.removed).toContain('harness2-deep');
    expect(explanation.chosenUpstreamId).toBe('local-lemonade');

    const asserted = structuredClone(deep);
    (asserted.harness as any).providerIsLocal = true;
    const router2 = new Eluvix({
      strategy: 'cost-complexity',
      egressPolicy: 'local-only',
      upstreams: [structuredClone(lemonade), asserted],
    });
    const explanation2 = router2.explainRoute({
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
    });
    const egressStep2 = explanation2.steps.find(s => s.stage === 'egress-policy');
    expect(egressStep2?.removed || []).not.toContain('harness2-deep');
  });
});

describe('harness2 process-group kill', () => {
  function sleepSpec(upstream: UpstreamConfig): Record<string, unknown> {
    const h2 = (upstream.harness as any).harness2;
    return {
      run_id: 'h2-sleep',
      prompt: 'Sleep [[sleep]]',
      runs_dir: h2.runsDir,
      k: 1,
    };
  }

  async function expectGrandchildDead(upstream: UpstreamConfig): Promise<void> {
    const runsDir = (upstream.harness as any).harness2.runsDir as string;
    const pid = Number(fs.readFileSync(path.join(runsDir, 'grandchild.pid'), 'utf-8'));
    expect(pid).toBeGreaterThan(0);
    // Poll briefly: SIGTERM to the group, then SIGKILL after grace.
    const deadline = Date.now() + 5000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
        const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
        alive = state !== 'Z' && state !== 'X';
      } catch {
        alive = false;
      }
      if (!alive) break;
      await new Promise(r => setTimeout(r, 100));
    }
    expect(alive).toBe(false);
  }

  it('timeout kills the whole process group', async () => {
    const upstream = harness2Upstream();
    const h2 = (upstream.harness as any).harness2;
    await expect(
      runHarness2Runner(process.execPath, h2.runnerPath, sleepSpec(upstream), buildChildEnv(), 800)
    ).rejects.toThrow('timed out after 800ms');
    await expectGrandchildDead(upstream);
  }, 20000);

  it('client abort kills the whole process group', async () => {
    const upstream = harness2Upstream();
    const controller = new AbortController();
    const promise = forwardHarness2Harness(
      upstream,
      chatRequest('Sleep [[sleep]]'),
      60000,
      controller.signal
    );
    // Wait until the stub recorded its grandchild, then abort.
    const runsDir = (upstream.harness as any).harness2.runsDir as string;
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(path.join(runsDir, 'grandchild.pid')) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }
    controller.abort();
    await expect(promise).rejects.toThrow('Client aborted');
    await expectGrandchildDead(upstream);
  }, 20000);
});

describe('shipped runner OpenCode provider config shape', () => {
  // Regression: the runner originally wrote the OpenCode v2 config shape
  // ("providers" + "@opencode/ai/providers/openai-compatible"), which
  // Harness²'s pinned OpenCode v1.14.18 rejects at startup with
  // 'Configuration is invalid … Unrecognized key: "providers"'
  // (found live on pallando, 2026-12-22). The workspace opencode.json
  // must use the v1 shape: "provider" + "@ai-sdk/openai-compatible" +
  // options.baseURL/apiKey env reference.
  it('writes the v1 provider shape the pinned OpenCode accepts', () => {
    const runnerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'harness2-runner.py');
    const source = fs.readFileSync(runnerPath, 'utf8');
    expect(source).toContain('"provider": {');
    expect(source).toContain('"npm": "@ai-sdk/openai-compatible"');
    expect(source).toContain('"apiKey": "{env:ELUVIX_API_KEY}"');
    expect(source).not.toContain('"providers"');
    expect(source).not.toContain('@opencode/ai/providers');
  });
});
