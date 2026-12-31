// cai harness adapter tests (Phase 4). The fake `cai` CLI below records
// every invocation's argv + env shape (never secret values) to a record
// file and behaves per a scenario JSON (stdout/stderr/exit code/sleep/
// file edits/commit), so argv construction, env scoping, approval
// mapping, diff capture, and outcome reporting are deterministic.
//
// No live gateway, no live cai binary, and no network are involved.
// The spawn gate still applies: the fake runs as `node <script>` only
// under ELUVIX_ALLOW_TEST_AGENTS=1 (set by test-setup.ts), exactly like
// the fake Multica CLI in multica-harness.test.ts. Git operations run
// against real temp repos with the system git. Async tests carry a
// 30s timeout: fixture setup + dispatch spawn real git a dozen times,
// and wrapper git installs can take ~0.5s per invocation.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  forwardCaiHarness,
  buildCaiArgv,
  buildCaiChildEnv,
  buildCaiMcpServersConfig,
  filterCaiAutoApproveTools,
  measureCaiUsage,
  parseGitStatusPorcelain,
  parseGitNumstat,
  diffCaiFileResults,
  runCaiProcess,
  validateCaiRepo,
  type CaiResolvedConfig
} from '../harness/cai.js';
import { resolveHarnessKind } from '../harness/index.js';
import { isLocalUpstream, isLoopbackUpstream } from '../cost.js';
import { createNamedApiKey, clearApiKeysCache } from '../auth.js';
import { getDb } from '../db.js';
import { detectUpstreamModels } from '../discovery.js';
import { Eluvix, type UpstreamConfig } from '../index.js';

const tmpDirs: string[] = [];
const originalEnv = { ...process.env };
let xdgRoot = '';

beforeEach(() => {
  xdgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-cai-xdg-'));
  tmpDirs.push(xdgRoot);
  process.env.XDG_CONFIG_HOME = path.join(xdgRoot, 'config');
  process.env.XDG_DATA_HOME = path.join(xdgRoot, 'data');
  clearApiKeysCache();
});

afterEach(() => {
  for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  clearApiKeysCache();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function makeGitRepo(): string {
  const repo = mkTmpDir('eluvix-cai-repo-');
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'cai-test@example.invalid']);
  git(repo, ['config', 'user.name', 'cai test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\nline two\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'initial']);
  return fs.realpathSync(repo);
}

interface CaiScenario {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  sleepMs?: number;
  ignoreSigterm?: boolean;
  stdoutBytes?: number;
  edits?: Array<{ path: string; content?: string; delete?: boolean }>;
  commitAll?: boolean;
}

interface CaiRecord {
  argv: string[];
  cwd: string;
  openaiApiBase: string | null;
  hasOpenaiApiKey: boolean;
  openaiApiKeyPrefix: string | null;
  hasAdminPassword: boolean;
  hasNextAuthSecret: boolean;
  hasEluvixHops: boolean;
  crewsaidarrVars: string[];
  anthropicVars: string[];
  mcpFile: any;
  mcpFileMode: string | null;
}

const FAKE_CAI_CLI = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const recordPath = process.argv[2];
const scenarioPath = process.argv[3];
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
const argv = process.argv.slice(4);
const env = process.env;
const record = {
  argv,
  cwd: process.cwd(),
  openaiApiBase: env.OPENAI_API_BASE || null,
  hasOpenaiApiKey: Boolean(env.OPENAI_API_KEY),
  openaiApiKeyPrefix: env.OPENAI_API_KEY ? env.OPENAI_API_KEY.slice(0, 4) : null,
  hasAdminPassword: 'ADMIN_PASSWORD' in env,
  hasNextAuthSecret: 'NEXTAUTH_SECRET' in env,
  hasEluvixHops: 'ELUVIX_HOPS' in env,
  crewsaidarrVars: Object.keys(env).filter((k) => k.startsWith('CREWSAIDARR_')),
  anthropicVars: Object.keys(env).filter((k) => k.startsWith('ANTHROPIC_')),
  mcpFile: null,
  mcpFileMode: null,
};
const mcpIdx = argv.indexOf('--mcp-servers-files');
if (mcpIdx >= 0) {
  const p = argv[mcpIdx + 1];
  record.mcpFile = JSON.parse(fs.readFileSync(p, 'utf8'));
  record.mcpFileMode = (fs.statSync(p).mode & 0o777).toString(8);
}
fs.writeFileSync(recordPath, JSON.stringify(record));
if (scenario.ignoreSigterm) process.on('SIGTERM', () => {});
for (const edit of scenario.edits || []) {
  const target = path.join(process.cwd(), edit.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (edit.delete) fs.rmSync(target, { force: true });
  else fs.writeFileSync(target, edit.content ?? '');
}
if (scenario.commitAll) {
  execFileSync('git', ['add', '-A'], { cwd: process.cwd() });
  execFileSync('git', ['commit', '-m', 'fake cai commit'], { cwd: process.cwd() });
}
if (scenario.stdout) process.stdout.write(scenario.stdout);
if (scenario.stderr) process.stderr.write(scenario.stderr);
if (scenario.stdoutBytes) process.stdout.write('x'.repeat(scenario.stdoutBytes));
const finish = () => process.exit(scenario.exitCode ?? 0);
if (scenario.sleepMs) setTimeout(finish, scenario.sleepMs);
else finish();
`;

interface Fixture {
  repo: string;
  recordPath: string;
  upstream: UpstreamConfig;
  rawKey: string;
  owner: string;
}

function makeFixture(
  scenario: CaiScenario,
  harnessOverrides: Record<string, unknown> = {},
  keyInput: { userId?: string; scopes?: string[] } = {}
): Fixture {
  const repo = makeGitRepo();
  const work = mkTmpDir('eluvix-cai-fake-');
  const scriptPath = path.join(work, 'fake-cai.mjs');
  const recordPath = path.join(work, 'record.json');
  const scenarioPath = path.join(work, 'scenario.json');
  fs.writeFileSync(scriptPath, FAKE_CAI_CLI);
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
  const owner = keyInput.userId || 'cai-owner';
  const created = createNamedApiKey({
    label: 'cai harness test',
    userId: owner,
    scopes: (keyInput.scopes as any) || ['chat'],
    maxDailySpendUsd: 5
  });
  const upstream = {
    id: 'cai-1',
    name: 'CrewsAIdarr',
    type: 'harness',
    endpoint: 'cai://local',
    priority: 30,
    models: ['harness/cai'],
    apiKey: created.key,
    harness: {
      kind: 'cai',
      // process.execPath, not bare 'node': findOnPath skips group/world-writable
      // PATH dirs (CI toolcache), so the trust gate cannot resolve 'node' there.
      command: [process.execPath, scriptPath, recordPath, scenarioPath],
      cai: { repoPath: repo },
      ...harnessOverrides
    }
  } as unknown as UpstreamConfig;
  return { repo, recordPath, upstream, rawKey: created.key, owner };
}

function readRecord(fixture: Fixture): CaiRecord {
  return JSON.parse(fs.readFileSync(fixture.recordPath, 'utf8')) as CaiRecord;
}

async function dispatch(
  fixture: Fixture,
  prompt = 'fix the thing',
  scope?: { userId: string; sessionId?: string; origin: 'client' }
): Promise<{ res: Response; body: any; text: string }> {
  const res = await forwardCaiHarness(
    fixture.upstream,
    { model: 'harness/cai', messages: [{ role: 'user', content: prompt }] },
    60000,
    undefined,
    scope || { userId: fixture.owner, origin: 'client' },
    0
  );
  const body = await res.json();
  return { res, body, text: body.choices[0].message.content as string };
}

function baseCfg(overrides: Partial<CaiResolvedConfig> = {}): CaiResolvedConfig {
  return {
    repoPath: '/repo',
    model: 'openai/auto',
    gatewayUrl: 'http://127.0.0.1:3588/api/v1',
    timeoutMs: 900000,
    allowShell: false,
    allowOrchestrate: false,
    mcpEnabled: false,
    command: 'cai',
    args: [],
    approvals: 'auto-approve-readonly',
    autoApproveTools: [],
    sessionMode: 'per-request',
    mcpServers: [],
    cai: {},
    ...overrides
  };
}

describe('cai kind registration', () => {
  it('infers kind cai from cai:// endpoint', () => {
    const upstream = { endpoint: 'cai://local' } as UpstreamConfig;
    expect(resolveHarnessKind(upstream)).toBe('cai');
  });

  it('classifies cai as non-local by default (fail closed)', () => {
    const upstream = {
      type: 'harness',
      endpoint: 'cai://local',
      harness: { kind: 'cai' }
    } as unknown as UpstreamConfig;
    expect(isLocalUpstream(upstream)).toBe(false);
    expect(isLoopbackUpstream(upstream)).toBe(false);
  });

  it('honours explicit providerIsLocal assertion for cai', () => {
    const upstream = {
      type: 'harness',
      endpoint: 'cai://local',
      harness: { kind: 'cai', providerIsLocal: true }
    } as unknown as UpstreamConfig;
    expect(isLocalUpstream(upstream)).toBe(true);
  });

  it('discovery advertises harness/cai for a cai:// upstream without explicit kind', async () => {
    const upstream = {
      id: 'cai-disc',
      name: 'CrewsAIdarr',
      type: 'harness',
      endpoint: 'cai://local',
      priority: 30,
      models: []
    } as unknown as UpstreamConfig;
    await expect(detectUpstreamModels(upstream, 1000)).resolves.toEqual([
      'harness/cai',
      'cai/default'
    ]);
  });

  it('discovery keeps configured models and explicit kind (negative controls)', async () => {
    const configured = {
      id: 'cai-disc-2',
      name: 'CrewsAIdarr',
      type: 'harness',
      endpoint: 'cai://local',
      priority: 30,
      models: ['harness/cai']
    } as unknown as UpstreamConfig;
    await expect(detectUpstreamModels(configured, 1000)).resolves.toEqual(['harness/cai']);

    const explicit = {
      id: 'tf-disc',
      name: 'TrueForge',
      type: 'harness',
      endpoint: 'cai://local',
      priority: 30,
      models: [],
      harness: { kind: 'trueforge' }
    } as unknown as UpstreamConfig;
    await expect(detectUpstreamModels(explicit, 1000)).resolves.toEqual([
      'harness/trueforge',
      'trueforge/default'
    ]);
  });

  it(
    'response cache never replays a cai run: a repeated task re-executes after the tree is reset',
    { timeout: 30000 },
    async () => {
      const fixture = makeFixture({
        stdout: 'done',
        edits: [{ path: 'made.txt', content: 'run output\n' }]
      });
      const router = new Eluvix({
        cache: { enabled: true, ttlSeconds: 3600 },
        upstreams: [fixture.upstream]
      });
      const request = {
        model: 'harness/cai',
        messages: [{ role: 'user' as const, content: 'make the file' }]
      };
      const options = { scope: { userId: fixture.owner, origin: 'client' as const } };

      const first = await router.routeChatCompletion(request, options);
      expect(first.status).toBe(200);
      await first.json();
      expect(fs.existsSync(path.join(fixture.repo, 'made.txt'))).toBe(true);

      // Reset the working tree, then repeat the identical request. A
      // cache replay would claim the earlier edits happened again
      // without running cai; the file must be recreated by a real run.
      fs.rmSync(path.join(fixture.repo, 'made.txt'));
      const second = await router.routeChatCompletion(request, options);
      expect(second.status).toBe(200);
      expect(second.headers.get('X-Eluvix-Cache')).not.toBe('HIT');
      await second.json();
      expect(fs.existsSync(path.join(fixture.repo, 'made.txt'))).toBe(true);
    }
  );
});

describe('cai argv construction (no shell)', () => {
  it('builds the default one-shot argv with file-tools-only approval', () => {
    const argv = buildCaiArgv(baseCfg(), 'do the task');
    expect(argv).toEqual([
      '--message',
      'do the task',
      '--yes',
      '--no-suggest-shell-commands',
      '--no-check-update',
      '--no-auto-commits',
      '--linear-output',
      '--model',
      'openai/auto'
    ]);
    expect(argv).not.toContain('--yolo');
    expect(argv).not.toContain('--yes-always-commands');
  });

  it('maps allowShell to --yes-always-commands, never --yolo', () => {
    const argv = buildCaiArgv(baseCfg({ allowShell: true }), 'task');
    expect(argv).toContain('--yes-always-commands');
    expect(argv).not.toContain('--yolo');
    expect(argv).not.toContain('--no-suggest-shell-commands');
  });

  it('maps read-only policy to --dry-run without --yes', () => {
    const argv = buildCaiArgv(baseCfg({ approvals: 'read-only' }), 'task');
    expect(argv).toContain('--dry-run');
    expect(argv).not.toContain('--yes');
  });

  it('maps auto-deny policy to no approval flags', () => {
    const argv = buildCaiArgv(baseCfg({ approvals: 'auto-deny' }), 'task');
    expect(argv).not.toContain('--yes');
    expect(argv).not.toContain('--yes-always-commands');
    expect(argv).not.toContain('--dry-run');
  });

  it('maps architect/editor/edit-format/map-tokens fields', () => {
    const argv = buildCaiArgv(
      baseCfg({ architectModel: 'openai/arch', editorModel: 'openai/edit', repoMapTokens: 2048 }),
      'task'
    );
    expect(argv).toContain('--architect');
    expect(argv[argv.indexOf('--model') + 1]).toBe('openai/arch');
    expect(argv[argv.indexOf('--editor-model') + 1]).toBe('openai/edit');
    expect(argv[argv.indexOf('--map-tokens') + 1]).toBe('2048');

    const diffArgv = buildCaiArgv(baseCfg({ editFormat: 'diff' }), 'task');
    expect(diffArgv[diffArgv.indexOf('--edit-format') + 1]).toBe('diff');
  });

  it('passes prompt shell metacharacters as one verbatim argv element', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'done' });
    const prompt = 'fix $(rm -rf /) `whoami` ; echo pwned > /tmp/x';
    await dispatch(fixture, prompt);
    const record = readRecord(fixture);
    const msgIdx = record.argv.indexOf('--message');
    expect(record.argv[msgIdx + 1]).toContain(prompt);
  });

  it('refuses --yolo and credential smuggling in operator args', { timeout: 30000 }, async () => {
    const yolo = makeFixture({ stdout: 'x' }, { args: ['--yolo'] });
    await expect(dispatch(yolo)).rejects.toThrow(/refuses operator arg --yolo/);
    expect(fs.existsSync(yolo.recordPath)).toBe(false);

    const shell = makeFixture({ stdout: 'x' }, { args: ['--yes-always-commands'] });
    await expect(dispatch(shell)).rejects.toThrow(/allowShell is false/);

    const cred = makeFixture({ stdout: 'x' }, { args: ['--openai-api-key=sk-x'] });
    await expect(dispatch(cred)).rejects.toThrow(/refuses operator arg/);
  });
});

describe('cai env scoping (G5)', () => {
  it('buildCaiChildEnv carries exactly gateway base + scoped key over the scrub', () => {
    process.env.ADMIN_PASSWORD = 'admin-secret';
    process.env.OPENAI_API_BASE = 'http://evil.example/v1';
    process.env.OPENAI_API_KEY = 'sk-ambient';
    process.env.CREWSAIDARR_YES_ALWAYS_COMMANDS = '1';
    process.env.ELUVIX_HOPS = '5';
    const env = buildCaiChildEnv('http://127.0.0.1:3588/api/v1', 'elx_scoped');
    expect(env.OPENAI_API_BASE).toBe('http://127.0.0.1:3588/api/v1');
    expect(env.OPENAI_API_KEY).toBe('elx_scoped');
    expect(env.ADMIN_PASSWORD).toBeUndefined();
    expect(env.CREWSAIDARR_YES_ALWAYS_COMMANDS).toBeUndefined();
    expect(env.ELUVIX_HOPS).toBeUndefined();
    expect(env.ELUVIX_ORIGIN).toBe('harness');
  });

  it('spawned child sees only the scoped env, not ambient secrets', { timeout: 30000 }, async () => {
    process.env.ADMIN_PASSWORD = 'admin-secret';
    process.env.NEXTAUTH_SECRET = 'session-secret';
    process.env.OPENAI_API_BASE = 'http://evil.example/v1';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-ambient';
    process.env.CREWSAIDARR_YOLO = '1';
    process.env.ELUVIX_HOPS = '3';
    const fixture = makeFixture({ stdout: 'ok' });
    await dispatch(fixture);
    const record = readRecord(fixture);
    expect(record.openaiApiBase).toBe('http://127.0.0.1:3588/api/v1');
    expect(record.hasOpenaiApiKey).toBe(true);
    expect(record.openaiApiKeyPrefix).toBe('elx_');
    expect(record.hasAdminPassword).toBe(false);
    expect(record.hasNextAuthSecret).toBe(false);
    expect(record.hasEluvixHops).toBe(false);
    expect(record.crewsaidarrVars).toEqual([]);
    expect(record.anthropicVars).toEqual([]);
  });
});

describe('cai repo validation', () => {
  it('rejects missing and non-git paths', () => {
    expect(() => validateCaiRepo('/nonexistent/eluvix-cai')).toThrow(/does not exist/);
    const plain = mkTmpDir('eluvix-cai-plain-');
    expect(() => validateCaiRepo(plain)).toThrow(/not inside a git work tree/);
  });

  it('canonicalises a symlinked repo alias to the real root', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'ok' });
    const linkParent = mkTmpDir('eluvix-cai-link-');
    const link = path.join(linkParent, 'repo-link');
    fs.symlinkSync(fixture.repo, link);
    (fixture.upstream.harness as any).cai.repoPath = link;
    const { text } = await dispatch(fixture);
    const record = readRecord(fixture);
    expect(record.cwd).toBe(fixture.repo);
    expect(text).toContain(`repo: ${fixture.repo}`);
    expect(text).not.toContain(link);
  });

  it('accepts a subdirectory as cwd with the repo root as diff base', { timeout: 30000 }, async () => {
    const fixture = makeFixture({
      stdout: 'ok',
      // Edits land relative to the child cwd (<repo>/sub).
      edits: [{ path: 'new.txt', content: 'hello\n' }]
    });
    fs.mkdirSync(path.join(fixture.repo, 'sub'));
    (fixture.upstream.harness as any).cai.repoPath = path.join(fixture.repo, 'sub');
    const { text } = await dispatch(fixture);
    const record = readRecord(fixture);
    expect(record.cwd).toBe(path.join(fixture.repo, 'sub'));
    expect(text).toContain('untracked: sub/new.txt');
  });

  it('refuses Eluvix state directories as target repo', () => {
    const configDir = path.join(xdgRoot, 'config', 'eluvix');
    fs.mkdirSync(configDir, { recursive: true });
    git(configDir, ['init', '-b', 'main']);
    expect(() => validateCaiRepo(configDir)).toThrow(/own state directory/);
  });

  it('refuses dispatch without a configured repo', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'ok' });
    delete (fixture.upstream.harness as any).cai.repoPath;
    await expect(dispatch(fixture)).rejects.toThrow(/requires a target repo/);
    expect(fs.existsSync(fixture.recordPath)).toBe(false);
  });
});

describe('cai approvals (G8)', () => {
  it('refuses approval policy never before spawning', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'ok' }, { approvals: 'never' });
    await expect(dispatch(fixture)).rejects.toThrow(/approval policy "never"/);
    expect(fs.existsSync(fixture.recordPath)).toBe(false);
  });

  it('strips orchestrate/delegate from autoApproveTools by default', () => {
    const { effective, stripped } = filterCaiAutoApproveTools(
      ['orchestrate', 'delegate', 'read_file'],
      false
    );
    expect(effective).toEqual(['read_file']);
    expect(stripped).toEqual(['orchestrate', 'delegate']);
    const allowed = filterCaiAutoApproveTools(['orchestrate'], true);
    expect(allowed.effective).toEqual(['orchestrate']);
    expect(allowed.stripped).toEqual([]);
  });

  it('reports stripped tools and shell denial in the run report', { timeout: 30000 }, async () => {
    const fixture = makeFixture(
      { stdout: 'ok' },
      { autoApproveTools: ['orchestrate', 'delegate', 'read_file'] }
    );
    const { text } = await dispatch(fixture);
    expect(text).toContain('shell commands denied');
    expect(text).toContain('orchestrate/delegate stripped from autoApproveTools');
    const record = readRecord(fixture);
    expect(record.argv).toContain('--yes');
    expect(record.argv).not.toContain('--yes-always-commands');
  });
});

describe('cai gateway key (G10)', () => {
  it('refuses missing, provider, unknown, and wrong-scope keys', { timeout: 30000 }, async () => {
    const missing = makeFixture({ stdout: 'ok' });
    delete (missing.upstream as any).apiKey;
    await expect(dispatch(missing)).rejects.toThrow(/requires a scoped elx_ key/);

    const provider = makeFixture({ stdout: 'ok' });
    (provider.upstream as any).apiKey = 'sk-provider-key';
    await expect(dispatch(provider)).rejects.toThrow(/does not look like one/);

    const unknown = makeFixture({ stdout: 'ok' });
    (unknown.upstream as any).apiKey = 'elx_unknownunknownunknownunknown12';
    await expect(dispatch(unknown)).rejects.toThrow(/gateway key refused/);

    const wrongScope = makeFixture({ stdout: 'ok' }, {}, { scopes: ['mcp'] });
    await expect(dispatch(wrongScope)).rejects.toThrow(/gateway key refused/);
  });
});

describe('cai diff capture and outcome reporting', () => {
  it('reports per-file results and the real diff for edits', { timeout: 30000 }, async () => {
    const fixture = makeFixture({
      stdout: 'I edited the files.',
      edits: [
        { path: 'README.md', content: '# fixture\nline two\nline three\n' },
        { path: 'src/new.ts', content: 'export const x = 1;\n' }
      ]
    });
    const { res, text } = await dispatch(fixture);
    expect(res.headers.get('x-eluvix-harness')).toBe('cai');
    expect(res.headers.get('x-eluvix-cai-files-changed')).toBe('2');
    expect(text).toContain('modified: README.md (+1/-0)');
    expect(text).toContain('untracked: src/new.ts');
    expect(text).toContain('+line three');
    expect(text).toContain('nothing was applied or committed by Eluvix');
    // Working tree really carries the edits; nothing was committed.
    expect(fs.readFileSync(path.join(fixture.repo, 'src/new.ts'), 'utf8')).toContain('export const x');
    expect(git(fixture.repo, ['log', '--oneline']).trim().split('\n')).toHaveLength(1);
  });

  it('reports exit 0 with no diff as no-edits, not success', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'All done!', exitCode: 0 });
    const { res, body, text } = await dispatch(fixture);
    expect(res.headers.get('x-eluvix-cai-files-changed')).toBe('0');
    expect(text).toContain('exited 0 but made no edits');
    expect(text).toContain('files changed: none');
    expect(body.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    expect(text).toContain('usage: unmeasured');
  });

  it('reports non-zero exit with stderr tail and still returns a completion', { timeout: 30000 }, async () => {
    const fixture = makeFixture({
      stdout: '',
      stderr: 'gateway unreachable',
      exitCode: 3
    });
    const { res, text } = await dispatch(fixture);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-eluvix-cai-exit-code')).toBe('3');
    expect(text).toContain('exit code 3');
    expect(text).toContain('gateway unreachable');
  });

  it('separates pre-existing dirty files from run edits', { timeout: 30000 }, async () => {
    const fixture = makeFixture({
      stdout: 'ok',
      edits: [{ path: 'made-by-cai.txt', content: 'new\n' }]
    });
    fs.writeFileSync(path.join(fixture.repo, 'pre-dirty.txt'), 'already here\n');
    const { text } = await dispatch(fixture);
    expect(text).toContain('untracked: made-by-cai.txt');
    expect(text).toContain('pre-existing dirty files untouched by this run: pre-dirty.txt');
  });

  it('warns when HEAD moved during the run', { timeout: 30000 }, async () => {
    const fixture = makeFixture({
      stdout: 'committed it myself',
      edits: [{ path: 'sneaky.txt', content: 'x\n' }],
      commitAll: true
    });
    const { text } = await dispatch(fixture);
    expect(text).toContain('HEAD moved during the run');
  });

  it('refuses tool-bearing requests instead of dropping tools', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'ok' });
    await expect(
      forwardCaiHarness(
        fixture.upstream,
        {
          model: 'harness/cai',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ type: 'function', function: { name: 'f' } }]
        },
        60000,
        undefined,
        { userId: fixture.owner, origin: 'client' },
        0
      )
    ).rejects.toThrow(/does not support client tool calling/);
  });
});

describe('cai process discipline', () => {
  it('times out with SIGTERM and reports the outcome', { timeout: 30000 }, async () => {
    const work = mkTmpDir('eluvix-cai-runner-');
    const scriptPath = path.join(work, 'fake-cai.mjs');
    const recordPath = path.join(work, 'record.json');
    const scenarioPath = path.join(work, 'scenario.json');
    fs.writeFileSync(scriptPath, FAKE_CAI_CLI);
    fs.writeFileSync(scenarioPath, JSON.stringify({ sleepMs: 30000 }));
    const outcome = await runCaiProcess({
      bin: process.execPath,
      argv: [scriptPath, recordPath, scenarioPath],
      cwd: work,
      env: { PATH: process.env.PATH || '' },
      timeoutMs: 300
    });
    expect(outcome.timedOut).toBe(true);
    expect(outcome.signal).toBe('SIGTERM');
    expect(outcome.durationMs).toBeLessThan(5000);
  });

  it('escalates to SIGKILL when the child ignores SIGTERM', { timeout: 30000 }, async () => {
    const work = mkTmpDir('eluvix-cai-runner-');
    const scriptPath = path.join(work, 'fake-cai.mjs');
    const recordPath = path.join(work, 'record.json');
    const scenarioPath = path.join(work, 'scenario.json');
    fs.writeFileSync(scriptPath, FAKE_CAI_CLI);
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({ sleepMs: 30000, ignoreSigterm: true })
    );
    const outcome = await runCaiProcess({
      bin: process.execPath,
      argv: [scriptPath, recordPath, scenarioPath],
      cwd: work,
      env: { PATH: process.env.PATH || '' },
      // Long enough for the child to install its SIGTERM-ignore handler
      // before the timeout fires, even on a slow sandbox.
      timeoutMs: 2000
    });
    expect(outcome.timedOut).toBe(true);
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.durationMs).toBeLessThan(10000);
  });

  it('kills the child when stdout exceeds the 8 MiB cap', { timeout: 30000 }, async () => {
    const work = mkTmpDir('eluvix-cai-runner-');
    const scriptPath = path.join(work, 'fake-cai.mjs');
    const recordPath = path.join(work, 'record.json');
    const scenarioPath = path.join(work, 'scenario.json');
    fs.writeFileSync(scriptPath, FAKE_CAI_CLI);
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({ stdoutBytes: 9 * 1024 * 1024, sleepMs: 30000 })
    );
    const outcome = await runCaiProcess({
      bin: process.execPath,
      argv: [scriptPath, recordPath, scenarioPath],
      cwd: work,
      env: { PATH: process.env.PATH || '' },
      timeoutMs: 30000
    });
    expect(outcome.stdoutExceeded).toBe(true);
    expect(outcome.stdout.length).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('negative control: without ELUVIX_ALLOW_TEST_AGENTS a node cai agent is denied', { timeout: 30000 }, async () => {
    const fixture = makeFixture({ stdout: 'ok' });
    const saved = process.env.ELUVIX_ALLOW_TEST_AGENTS;
    delete process.env.ELUVIX_ALLOW_TEST_AGENTS;
    try {
      await expect(dispatch(fixture)).rejects.toThrow(/cai CLI not available/);
    } finally {
      if (saved !== undefined) process.env.ELUVIX_ALLOW_TEST_AGENTS = saved;
    }
    expect(fs.existsSync(fixture.recordPath)).toBe(false);
  });
});

describe('cai measured usage join', () => {
  it('sums request_logs for the key owner over the window only', () => {
    const db = getDb();
    const insert = (userId: string, ts: string, p: number, c: number, cost: number) =>
      db
        .prepare(
          `INSERT INTO request_logs (timestamp, model, upstream_id, status, duration_ms,
             prompt_tokens, completion_tokens, cost_usd, user_id)
           VALUES (?, 'openai/auto', 'gw', 200, 100, ?, ?, ?, ?)`
        )
        .run(ts, p, c, cost, userId);
    insert('cai-owner', '2026-12-24 12:00:10', 100, 50, 0.01);
    insert('cai-owner', '2026-12-24 12:00:20', 200, 70, 0.02);
    insert('other-owner', '2026-12-24 12:00:15', 999, 999, 9.99);
    insert('cai-owner', '2026-12-24 13:00:00', 555, 555, 5.55);
    const start = Date.parse('2026-12-24T12:00:00Z');
    const end = Date.parse('2026-12-24T12:01:00Z');
    const usage = measureCaiUsage('cai-owner', start, end);
    expect(usage).toEqual({
      promptTokens: 300,
      completionTokens: 120,
      costUsd: 0.03,
      gatewayCalls: 2
    });
    expect(measureCaiUsage('nobody', start, end)).toBeNull();
  });
});

describe('cai MCP seam passthrough', () => {
  it('attaches the scoped key header only to loopback/LAN endpoints', () => {
    const { config, skipped } = buildCaiMcpServersConfig(
      [
        { name: 'eluvix-mcp', endpoint: 'http://127.0.0.1:3588/api/v1/mcp', transport: 'http' },
        { name: 'remote', endpoint: 'https://example.com/mcp', transport: 'http' },
        { name: 'stdio-srv', endpoint: 'stdio:///opt/eluvix/dist/mcp-stdio.js', transport: 'stdio' },
        { name: 'unix-srv', endpoint: '/tmp/sock', transport: 'unix' }
      ],
      'elx_scoped'
    );
    const servers = config.mcpServers as Record<string, any>;
    expect(servers['eluvix-mcp'].headers.Authorization).toBe('Bearer elx_scoped');
    expect(servers['remote'].headers).toBeUndefined();
    expect(servers['stdio-srv']).toEqual({
      transport: 'stdio',
      command: 'node',
      args: ['/opt/eluvix/dist/mcp-stdio.js']
    });
    expect(skipped).toEqual(['unix-srv']);
  });

  it('passes mcpServers via a 0600 temp file, never argv', { timeout: 30000 }, async () => {
    const fixture = makeFixture(
      { stdout: 'ok' },
      {
        mcpServers: [
          { name: 'eluvix-mcp', endpoint: 'http://127.0.0.1:3588/api/v1/mcp', transport: 'http' }
        ]
      }
    );
    await dispatch(fixture);
    const record = readRecord(fixture);
    expect(record.argv).toContain('--mcp-servers-files');
    expect(record.argv.join(' ')).not.toContain(fixture.rawKey);
    expect(record.mcpFile.mcpServers['eluvix-mcp'].url).toBe(
      'http://127.0.0.1:3588/api/v1/mcp'
    );
    expect(record.mcpFileMode).toBe('600');
  });
});

describe('cai git parsing helpers', () => {
  it('parses porcelain status and numstat, diffs snapshots', () => {
    const before = parseGitStatusPorcelain(' M README.md\0?? old.txt\0');
    const after = parseGitStatusPorcelain(' M README.md\0?? old.txt\0?? new.txt\0 D gone.txt\0');
    expect(before.get('README.md')).toBe(' M');
    const numstat = parseGitNumstat('3\t1\tREADME.md\0-\t-\timg.png\0');
    expect(numstat.get('README.md')).toEqual({ additions: 3, deletions: 1 });
    const { changed, preExisting } = diffCaiFileResults(before, after, numstat);
    expect(changed.map(f => f.path)).toEqual(['gone.txt', 'new.txt']);
    expect(preExisting).toEqual(['README.md', 'old.txt']);
  });
});
