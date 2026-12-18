// Antigravity SDK harness adapter tests (phase b). A stub runner (node
// script standing in for `python antigravity-sdk-runner.py`, allowed only
// under ELUVIX_ALLOW_TEST_AGENTS=1 from test-setup.ts, like the fake
// multica CLI) reads the JSON job spec on stdin, records argv + env
// presence + spec to a record file, and emits canned JSON-lines events.
// No live SDK, GPU, model, or network is involved.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  forwardAntigravitySdkHarness,
  forwardHarnessRequest,
  resolveHarnessKind,
  resolveAntigravitySdkConfig,
  parseAntigravitySdkEvent,
  isEluvixOwnEndpoint,
  clearAntigravitySdkSessions,
  isLocalUpstream,
  type UpstreamConfig,
} from '../index.js';
import type { RequestScope } from '../context/types.js';

const CONV_ID = 'conv-' + 'a'.repeat(32);

const tmpDirs: string[] = [];
let savedXdg: Record<string, string | undefined> = {};

beforeEach(() => {
  clearAntigravitySdkSessions();
  // XDG isolation: MCP wiring resolves the config path via getAppPaths.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-agysdk-xdg-'));
  tmpDirs.push(dir);
  savedXdg = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  };
  process.env.XDG_CONFIG_HOME = path.join(dir, 'config');
  process.env.XDG_DATA_HOME = path.join(dir, 'data');
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedXdg)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

// Stub runner. argv: [script, recordPath, scenarioPath].
const STUB_RUNNER = `
import fs from 'node:fs';
const recordPath = process.argv[2];
const scenario = JSON.parse(fs.readFileSync(process.argv[3], 'utf-8'));
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  let spec = null;
  try { spec = JSON.parse(stdin); } catch {}
  const records = fs.existsSync(recordPath)
    ? JSON.parse(fs.readFileSync(recordPath, 'utf-8'))
    : [];
  records.push({
    argv: process.argv.slice(2),
    spec,
    envKeys: Object.keys(process.env).sort(),
    hops: process.env.ELUVIX_HOPS || null,
    origin: process.env.ELUVIX_ORIGIN || null,
  });
  fs.writeFileSync(recordPath, JSON.stringify(records), 'utf-8');
  const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
  if (scenario.behavior === 'error-event') {
    emit({ type: 'error', message: 'model exploded' });
    process.exit(1);
  }
  if (scenario.behavior === 'malformed') {
    process.stdout.write('this is not json\\n');
    process.exit(0);
  }
  if (scenario.behavior === 'hang') {
    setTimeout(() => {}, 60000);
    return;
  }
  if (scenario.behavior === 'exit-nonzero') {
    process.stderr.write('runner died badly\\n');
    process.exit(2);
  }
  emit({ type: 'chunk', text: 'Hello ' });
  emit({ type: 'tool_call', name: 'view_file' });
  emit({ type: 'tool_result', name: 'view_file' });
  emit({ type: 'chunk', text: 'world' });
  if (scenario.behavior !== 'no-usage') {
    emit({ type: 'usage', prompt_tokens: 11, completion_tokens: 7, thoughts_tokens: 3, total_tokens: 21 });
  }
  emit({ type: 'done', conversation_id: scenario.conversationId || '${CONV_ID}', stop_reason: 'stop' });
});
`;

interface Stub {
  command: string[];
  recordPath: string;
}

function writeStub(scenario: Record<string, unknown> = {}): Stub {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-agysdk-'));
  tmpDirs.push(dir);
  const script = path.join(dir, 'stub-runner.mjs');
  const recordPath = path.join(dir, 'record.json');
  const scenarioPath = path.join(dir, 'scenario.json');
  fs.writeFileSync(script, STUB_RUNNER, 'utf-8');
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario), 'utf-8');
  // process.execPath, not bare 'node': findOnPath skips group/world-writable
  // PATH dirs, so on GitHub-hosted runners the toolcache node dir is skipped
  // and bare 'node' is "not found on PATH" (17 CI failures on PR #68). The
  // explicit interpreter path hits resolveCliExecutable's own-interpreter
  // exemption, like the multica/ACP stub agents.
  return { command: [process.execPath, script, recordPath, scenarioPath], recordPath };
}

function readRecords(recordPath: string): any[] {
  if (!fs.existsSync(recordPath)) return [];
  return JSON.parse(fs.readFileSync(recordPath, 'utf-8'));
}

function sdkUpstream(
  stub: Stub,
  sdk: Record<string, unknown>,
  harnessExtra: Record<string, unknown> = {},
  upstreamExtra: Record<string, unknown> = {}
): UpstreamConfig {
  return {
    id: 'agysdk-1',
    name: 'Antigravity SDK',
    type: 'harness',
    endpoint: 'antigravity-sdk://local',
    priority: 30,
    models: ['harness/antigravity-sdk', '*'],
    ...upstreamExtra,
    harness: {
      kind: 'antigravity-sdk',
      command: stub.command,
      antigravitySdk: sdk,
      ...harnessExtra,
    },
  } as unknown as UpstreamConfig;
}

const LITERT = { mode: 'litert', modelPath: '/models/gemma4/model.litertlm', backend: 'gpu' };
const REQ = {
  model: 'harness/antigravity-sdk',
  messages: [
    { role: 'system', content: 'You are careful.' },
    { role: 'user', content: 'Say hello' },
  ],
} as any;
const SCOPE: RequestScope = { userId: 'user-1', sessionId: 'sess-1', origin: 'client' };

describe('antigravity-sdk harness dispatch', () => {
  it('resolves kind from explicit config and from the endpoint scheme', () => {
    const stub = writeStub();
    expect(resolveHarnessKind(sdkUpstream(stub, LITERT))).toBe('antigravity-sdk');
    expect(
      resolveHarnessKind({
        id: 'x', name: 'x', type: 'harness', endpoint: 'antigravity-sdk://local',
        priority: 1, models: ['*'],
      } as UpstreamConfig)
    ).toBe('antigravity-sdk');
  });

  it('non-streaming litert turn: spec shape, text, usage mapping, headers', async () => {
    const stub = writeStub();
    const res = await forwardAntigravitySdkHarness(
      sdkUpstream(stub, { ...LITERT, enableSpeculativeDecoding: true }),
      REQ, 10000, undefined, SCOPE, 0
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-harness')).toBe('antigravity-sdk');
    expect(res.headers.get('x-eluvix-antigravity-sdk-conversation')).toBe(CONV_ID);
    expect(res.headers.get('x-eluvix-prompt-tokens')).toBe('11');
    expect(res.headers.get('x-eluvix-completion-tokens')).toBe('7');
    const body = await res.json();
    expect(body.choices[0].message.content).toBe('Hello world');
    expect(body.usage).toMatchObject({
      prompt_tokens: 11, completion_tokens: 7, total_tokens: 21, thoughts_tokens: 3,
    });

    const [record] = readRecords(stub.recordPath);
    expect(record.spec.mode).toBe('litert');
    expect(record.spec.model_path).toBe('/models/gemma4/model.litertlm');
    expect(record.spec.backend).toBe('gpu');
    expect(record.spec.enable_speculative_decoding).toBe(true);
    expect(record.spec.system_instructions).toBe('You are careful.');
    expect(record.spec.prompt).toContain('Say hello');
    expect(record.spec.policies.posture).toBe('deny-default-readonly');
    expect(record.spec.policies.readonly_tools).toContain('view_file');
    expect(record.spec.policies.readonly_tools).not.toContain('run_command');
    expect(record.spec.mcp_servers).toBeUndefined();
    expect(record.spec.workspaces).toBeUndefined();
    expect(record.hops).toBe('1');
    expect(record.origin).toBe('harness');
  });

  it('streaming turn emits SSE deltas, usage on the final chunk, [DONE]', async () => {
    const stub = writeStub();
    const res = await forwardAntigravitySdkHarness(
      sdkUpstream(stub, { mode: 'openai', model: 'gemma4:26b', baseUrl: 'http://localhost:11434/v1' }),
      { ...REQ, stream: true }, 10000, undefined, SCOPE, 0
    );
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('"content":"Hello "');
    expect(text).toContain('"content":"world"');
    expect(text).toContain('"prompt_tokens":11');
    expect(text).toContain(CONV_ID);
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    const [record] = readRecords(stub.recordPath);
    expect(record.spec.base_url).toBe('http://localhost:11434/v1');
    expect(record.spec.model).toBe('gemma4:26b');
  });

  it('dispatches through forwardHarnessRequest', async () => {
    const stub = writeStub();
    const res = await forwardHarnessRequest(sdkUpstream(stub, LITERT), REQ, 10000, undefined, SCOPE, 0);
    expect(res.status).toBe(200);
    expect((await res.json()).choices[0].message.content).toBe('Hello world');
  });

  it('estimates usage when the runner reports none', async () => {
    const stub = writeStub({ behavior: 'no-usage' });
    const res = await forwardAntigravitySdkHarness(sdkUpstream(stub, LITERT), REQ, 10000, undefined, SCOPE, 0);
    const body = await res.json();
    expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    expect(body.usage.total_tokens).toBe(body.usage.prompt_tokens + body.usage.completion_tokens);
  });
});

describe('antigravity-sdk refusals and validation', () => {
  it('refuses tool-bearing client requests', async () => {
    const stub = writeStub();
    await expect(
      forwardAntigravitySdkHarness(
        sdkUpstream(stub, LITERT),
        { ...REQ, tools: [{ type: 'function', function: { name: 'f' } }] },
        10000, undefined, SCOPE, 0
      )
    ).rejects.toThrow(/does not support client tool calling/);
    expect(readRecords(stub.recordPath)).toHaveLength(0);
  });

  it('refuses dispatch under approval policy "never"', async () => {
    const stub = writeStub();
    await expect(
      forwardAntigravitySdkHarness(
        sdkUpstream(stub, LITERT, { approvals: 'never' }),
        REQ, 10000, undefined, SCOPE, 0
      )
    ).rejects.toThrow(/approval policy "never"/);
    expect(readRecords(stub.recordPath)).toHaveLength(0);
  });

  it('requires an explicit mode', async () => {
    const stub = writeStub();
    await expect(resolveAntigravitySdkConfig(sdkUpstream(stub, {}))).rejects.toThrow(
      /antigravitySdk\.mode/
    );
  });

  it('litert: modelPath required, absolute, backend gpu/npu only', async () => {
    const stub = writeStub();
    await expect(
      resolveAntigravitySdkConfig(sdkUpstream(stub, { mode: 'litert' }))
    ).rejects.toThrow(/modelPath/);
    await expect(
      resolveAntigravitySdkConfig(sdkUpstream(stub, { mode: 'litert', modelPath: 'relative/model.litertlm' }))
    ).rejects.toThrow(/absolute path/);
    await expect(
      resolveAntigravitySdkConfig(sdkUpstream(stub, { ...LITERT, backend: 'cpu' }))
    ).rejects.toThrow(/no CPU backend/);
    const cfg = await resolveAntigravitySdkConfig(
      sdkUpstream(stub, { mode: 'litert', modelPath: '~/models/m.litertlm', backend: 'npu' })
    );
    expect(cfg.modelPath).toBe(path.join(os.homedir(), 'models/m.litertlm'));
    expect(cfg.backend).toBe('npu');
  });

  it('openai: baseUrl + model required, SSRF guard rejects metadata targets', async () => {
    const stub = writeStub();
    await expect(
      resolveAntigravitySdkConfig(sdkUpstream(stub, { mode: 'openai', model: 'm' }))
    ).rejects.toThrow(/baseUrl/);
    await expect(
      resolveAntigravitySdkConfig(sdkUpstream(stub, { mode: 'openai', baseUrl: 'http://localhost:11434/v1' }))
    ).rejects.toThrow(/antigravitySdk\.model/);
    await expect(
      resolveAntigravitySdkConfig(
        sdkUpstream(stub, { mode: 'openai', model: 'm', baseUrl: 'http://169.254.169.254/latest/meta-data' })
      )
    ).rejects.toThrow(/SSRF guard/);
    await expect(
      resolveAntigravitySdkConfig(
        sdkUpstream(stub, { mode: 'openai', model: 'm', baseUrl: 'http://user:pass@localhost:11434/v1' })
      )
    ).rejects.toThrow(/SSRF guard/);
  });

  it('openai: nested dispatch back into Eluvix is refused explicitly', async () => {
    const stub = writeStub();
    for (const baseUrl of [
      'http://127.0.0.1:3588/api/v1',
      'http://localhost:3001/v1',
      'http://192.168.1.20:3588/v1',
    ]) {
      await expect(
        resolveAntigravitySdkConfig(sdkUpstream(stub, { mode: 'openai', model: 'm', baseUrl }))
      ).rejects.toThrow(/nested dispatch back into the Eluvix gateway is not supported/);
    }
    // A public host on the same port is not Eluvix; loopback Ollama is fine.
    expect(isEluvixOwnEndpoint('https://example.com:3588/v1')).toBe(false);
    expect(isEluvixOwnEndpoint('http://localhost:11434/v1')).toBe(false);
    const cfg = await resolveAntigravitySdkConfig(
      sdkUpstream(stub, { mode: 'openai', model: 'm', baseUrl: 'http://localhost:1234/v1' })
    );
    expect(cfg.baseUrl).toBe('http://localhost:1234/v1');
  });

  it('gemini: model + apiKey required', async () => {
    const stub = writeStub();
    await expect(
      forwardAntigravitySdkHarness(
        sdkUpstream(stub, { mode: 'gemini' }), REQ, 10000, undefined, SCOPE, 0
      )
    ).rejects.toThrow(/antigravitySdk\.model/);
    await expect(
      forwardAntigravitySdkHarness(
        sdkUpstream(stub, { mode: 'gemini', model: 'gemini-2.5-flash' }),
        REQ, 10000, undefined, SCOPE, 0
      )
    ).rejects.toThrow(/requires a Gemini API key/);
    expect(readRecords(stub.recordPath)).toHaveLength(0);
  });
});

describe('antigravity-sdk secret handling', () => {
  it('gemini key travels in the stdin spec only — never argv, never env', async () => {
    const stub = writeStub();
    const secret = 'gemini-secret-value-123';
    const adminKey = 'ADMIN_' + 'PASSWORD';
    process.env[adminKey] = 'admin-secret-value';
    process.env.GEMINI_API_KEY = 'ambient-gemini-key';
    try {
      const res = await forwardAntigravitySdkHarness(
        sdkUpstream(
          stub,
          { mode: 'gemini', model: 'gemini-2.5-flash' },
          {},
          { apiKey: secret }
        ),
        REQ, 10000, undefined, SCOPE, 0
      );
      expect(res.status).toBe(200);
    } finally {
      delete process.env[adminKey];
      delete process.env.GEMINI_API_KEY;
    }
    const [record] = readRecords(stub.recordPath);
    expect(record.spec.api_key).toBe(secret);
    expect(record.argv.join(' ')).not.toContain(secret);
    expect(record.envKeys).not.toContain('GEMINI_API_KEY');
    expect(record.envKeys).not.toContain(adminKey);
    expect(record.envKeys).not.toContain('NEXTAUTH_SECRET');
  });
});

describe('antigravity-sdk locality / egress', () => {
  const base = (sdk: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({
      id: 'agysdk-1', name: 'SDK', type: 'harness', endpoint: 'antigravity-sdk://local',
      priority: 30, models: ['*'],
      harness: { kind: 'antigravity-sdk', antigravitySdk: sdk, ...extra },
    }) as unknown as UpstreamConfig;

  it('litert and openai-local are local; gemini is cloud', () => {
    expect(isLocalUpstream(base(LITERT))).toBe(true);
    expect(isLocalUpstream(base({ mode: 'openai', model: 'm', baseUrl: 'http://localhost:11434/v1' }))).toBe(true);
    expect(isLocalUpstream(base({ mode: 'openai', model: 'm', baseUrl: 'http://192.168.1.20:1234/v1' }))).toBe(true);
    expect(isLocalUpstream(base({ mode: 'openai', model: 'm', baseUrl: 'https://api.example.com/v1' }))).toBe(false);
    expect(isLocalUpstream(base({ mode: 'gemini', model: 'gemini-2.5-flash' }))).toBe(false);
  });

  it('mode decides locality — providerIsLocal cannot launder gemini into local-only', () => {
    expect(
      isLocalUpstream(base({ mode: 'gemini', model: 'gemini-2.5-flash' }, { providerIsLocal: true }))
    ).toBe(false);
    expect(isLocalUpstream(base({}))).toBe(false);
  });
});

describe('antigravity-sdk sessions', () => {
  it('conversation_id round-trips per (upstream, user, session) when sessionMode reuses', async () => {
    const stub = writeStub();
    const upstream = sdkUpstream(stub, LITERT, { sessionMode: 'per-eluvix-session' });
    await forwardAntigravitySdkHarness(upstream, REQ, 10000, undefined, SCOPE, 0);
    await forwardAntigravitySdkHarness(
      upstream,
      { model: REQ.model, messages: [{ role: 'user', content: 'again' }] } as any,
      10000, undefined, SCOPE, 0
    );
    // A different user must not inherit the conversation.
    await forwardAntigravitySdkHarness(
      upstream, REQ, 10000, undefined,
      { userId: 'user-2', sessionId: 'sess-1', origin: 'client' }, 0
    );
    const records = readRecords(stub.recordPath);
    expect(records[0].spec.conversation_id).toBeUndefined();
    expect(records[1].spec.conversation_id).toBe(CONV_ID);
    expect(records[1].spec.session_continuation_mode).toBe('create_or_resume');
    expect(records[1].spec.prompt).toBe('again');
    expect(records[2].spec.conversation_id).toBeUndefined();
  });

  it('per-request mode never reuses a conversation', async () => {
    const stub = writeStub();
    const upstream = sdkUpstream(stub, LITERT);
    await forwardAntigravitySdkHarness(upstream, REQ, 10000, undefined, SCOPE, 0);
    await forwardAntigravitySdkHarness(upstream, REQ, 10000, undefined, SCOPE, 0);
    const records = readRecords(stub.recordPath);
    expect(records[1].spec.conversation_id).toBeUndefined();
  });
});

describe('antigravity-sdk MCP wiring', () => {
  it('wires the Eluvix MCP stdio server identity-scoped with the read-only allowlist', async () => {
    const stub = writeStub();
    const res = await forwardAntigravitySdkHarness(
      sdkUpstream(stub, { ...LITERT, mcpEnabled: true }),
      REQ, 10000, undefined, SCOPE, 2
    );
    expect(res.status).toBe(200);
    const [record] = readRecords(stub.recordPath);
    expect(record.spec.mcp_servers).toHaveLength(1);
    const server = record.spec.mcp_servers[0];
    expect(server.name).toBe('eluvix');
    expect(server.command).toBe(process.execPath);
    expect(server.args[0]).toContain('mcp-stdio.js');
    expect(server.args.slice(1)).toEqual(['--user', 'user-1']);
    expect(server.env.ELUVIX_CONFIG_PATH).toContain('config.json');
    expect(server.env.ELUVIX_HOPS).toBe('3');
    expect(server.enabled_tools).toContain('eluvix_list_models');
    expect(server.enabled_tools).not.toContain('eluvix_route_chat');
    expect(record.spec.policies.mcp_tools).toEqual(server.enabled_tools);
    expect(record.hops).toBe('3');
  });
});

describe('antigravity-sdk runner failures', () => {
  it('error event surfaces as a thrown harness error', async () => {
    const stub = writeStub({ behavior: 'error-event' });
    await expect(
      forwardAntigravitySdkHarness(sdkUpstream(stub, LITERT), REQ, 10000, undefined, SCOPE, 0)
    ).rejects.toThrow(/model exploded/);
  });

  it('malformed event line is a hard error, not a truncated completion', async () => {
    const stub = writeStub({ behavior: 'malformed' });
    await expect(
      forwardAntigravitySdkHarness(sdkUpstream(stub, LITERT), REQ, 10000, undefined, SCOPE, 0)
    ).rejects.toThrow(/malformed event line/);
  });

  it('nonzero exit without an error event reports stderr tail', async () => {
    const stub = writeStub({ behavior: 'exit-nonzero' });
    await expect(
      forwardAntigravitySdkHarness(sdkUpstream(stub, LITERT), REQ, 10000, undefined, SCOPE, 0)
    ).rejects.toThrow(/exited with code 2.*runner died badly/);
  });

  it('timeout kills the runner', async () => {
    const stub = writeStub({ behavior: 'hang' });
    await expect(
      forwardAntigravitySdkHarness(sdkUpstream(stub, LITERT), REQ, 300, undefined, SCOPE, 0)
    ).rejects.toThrow(/timed out after 300ms/);
  });

  it('streaming error becomes a terminal SSE error frame', async () => {
    const stub = writeStub({ behavior: 'error-event' });
    const res = await forwardAntigravitySdkHarness(
      sdkUpstream(stub, LITERT), { ...REQ, stream: true }, 10000, undefined, SCOPE, 0
    );
    const text = await res.text();
    expect(text).toContain('model exploded');
    expect(text).toContain('harness_error');
  });

  it('parseAntigravitySdkEvent rejects garbage and unknown types', () => {
    expect(parseAntigravitySdkEvent('nope')).toBeNull();
    expect(parseAntigravitySdkEvent('{"type":"mystery"}')).toBeNull();
    expect(parseAntigravitySdkEvent('{"type":"chunk","text":"hi"}')).toEqual({
      type: 'chunk', text: 'hi',
    });
  });
});
