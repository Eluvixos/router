import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAppPaths } from './paths.js';
import { buildChildEnv } from './harness/env.js';

/**
 * Central resolution + validation for every CLI executable router-core
 * spawns on behalf of a config value (security audit C-1 / M-1 / M-2).
 *
 * Before this module, the antigravity forwarding path trusted the config's
 * `cliPath` verbatim, model discovery spawned it with no check at all, and
 * the ACP harness checked only `path.basename` — so a config value such as
 * `/tmp/dropped/goose` or `/any/dir/agy` named an arbitrary binary for the
 * router to execute. `resolveCliExecutable` is now the single gate:
 *
 *  1. The basename must be on the caller's allowlist.
 *  2. The command is resolved to a canonical path (PATH lookup for bare
 *     names, `realpath` for explicit paths — symlinks are followed, so a
 *     symlink cannot launder a denied location).
 *  3. The file must exist and be executable.
 *  4. The resolved path must not live under a denied directory:
 *     world-writable scratch space (`os.tmpdir()`, `/tmp`, `/var/tmp`,
 *     `/dev/shm`) or Eluvix's own config/data/layouts dirs — locations a
 *     local account, a dropped file, or a config/state channel can write.
 */

export const ANTIGRAVITY_CLI_BINARIES: readonly string[] = ['agy', 'antigravity'];

export const RAMALAMA_CLI_BINARIES: readonly string[] = ['ramalama'];

export const ARTCRAFT_CLI_BINARIES: readonly string[] = [
  'vectorcraft-cli',
  'photocraft-cli',
  'filmcraft-cli'
];

export const ACP_CLI_BINARIES: readonly string[] = [
  'goose',
  'opencode',
  'openhands',
  'claude-code-acp',
  'agy'
];

/**
 * The Multica CLI binary. The operator installs it themselves (`multica`
 * from multica.ai / the self-host installer); Eluvix never ships it — the
 * Multica License (Part I 1a) forbids embedding Multica as a component of
 * a commercially distributed product. The harness spawns it via
 * resolveCliExecutable with this allowlist only.
 */
export const MULTICA_CLI_BINARIES: readonly string[] = ['multica'];

/**
 * Python interpreters for shipped-runner harnesses (antigravity-sdk,
 * harness2). The runner scripts are Eluvix's own assets; the interpreter
 * is the operator's, where they installed the third-party framework
 * (google-antigravity / Harness²) — Eluvix never bundles either. A venv
 * interpreter resolves through its symlink to the real python binary;
 * versioned names (`python3.12`) pass via the resolver's versioned-suffix
 * rule.
 */
export const PYTHON_CLI_BINARIES: readonly string[] = ['python3', 'python'];

/**
 * The CrewsAIdarr CLI binaries (kind 'cai'). The operator installs
 * `cai` themselves (`pip install crewsaidarr` ships both the `cai`
 * and `crewsaidarr` console scripts); Eluvix never bundles it. The
 * harness spawns it via resolveCliExecutable with this allowlist
 * only — a bare config value cannot name an arbitrary binary.
 */
export const CAI_CLI_BINARIES: readonly string[] = ['cai', 'crewsaidarr'];

export interface ResolveCliExecutableOptions {
  /** Basenames that may execute (e.g. ANTIGRAVITY_CLI_BINARIES). */
  allowedBasenames: readonly string[];
  /** Environment used for PATH lookup and app-path derivation. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Extra directories to deny, beyond the built-in set. */
  extraDeniedDirs?: readonly string[];
}

function canonicalDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Directories a spawned CLI must never be resolved from. Exported for tests
 * and for callers that want to explain a denial.
 */
export function getDeniedCliDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const { configDir, dataDir, layoutsDir } = getAppPaths('eluvix');
  const raw = [
    os.tmpdir(),
    '/tmp',
    '/var/tmp',
    '/dev/shm',
    configDir,
    dataDir,
    layoutsDir
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of raw) {
    const canonical = canonicalDir(dir);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      dirs.push(canonical);
    }
  }
  return dirs;
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * True when group/world write bits let someone other than the owner
 * modify the file/dir. World-writable always counts. Group-writable
 * alone does not when the file is owned by the current user or root
 * (standard toolcache/nvm/Homebrew installs are group-writable by the
 * owner's own group); it counts when a third party owns it.
 */
function writableByOthers(stat: fs.Stats): boolean {
  if (process.platform === 'win32') return false;
  if ((stat.mode & 0o002) !== 0) return true;
  if ((stat.mode & 0o020) === 0) return false;
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  return !(stat.uid === 0 || (uid !== undefined && stat.uid === uid));
}

/**
 * True when `name` carries a file extension: a `.` after the last path
 * separator with at least one character after it. Written as index
 * arithmetic rather than a regex so uncontrolled names cannot drive
 * polynomial backtracking (CodeQL js/polynomial-redos). Exported for tests.
 */
export function hasFileExtension(name: string): boolean {
  const lastDot = name.lastIndexOf('.');
  if (lastDot < 0 || lastDot === name.length - 1) return false;
  return lastDot > Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
}

/**
 * True when `base` is an allowlisted basename, optionally with a Windows
 * `.exe` suffix or a versioned suffix (`python3.12`, `agy-2`): the suffix
 * must start with `-`, `.`, or `_`, then a digit, and contain only digits
 * and version separators — `python3.12evil` does not pass.
 */
function isAllowedCliBasename(base: string, allowedBasenames: readonly string[]): boolean {
  const name = base.toLowerCase().endsWith('.exe') ? base.slice(0, -4) : base;
  return allowedBasenames.some((allowed) => {
    if (name === allowed) return true;
    if (!name.startsWith(allowed) || name.length < allowed.length + 2) return false;
    const sep = name[allowed.length];
    if (sep !== '-' && sep !== '.' && sep !== '_') return false;
    const rest = name.slice(allowed.length + 1);
    if (rest[0] < '0' || rest[0] > '9') return false;
    for (const ch of rest) {
      const isDigit = ch >= '0' && ch <= '9';
      if (!isDigit && ch !== '.' && ch !== '-' && ch !== '_') return false;
    }
    return true;
  });
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const suffixes = process.platform === 'win32' && !hasFileExtension(name) ? ['', '.exe'] : [''];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    try {
      const dirStat = fs.statSync(dir);
      if (!dirStat.isDirectory()) continue;
      // Skip group/world-writable PATH dirs (another account could plant
      // a same-named binary ahead of the real one).
      if (writableByOthers(dirStat)) continue;
    } catch { continue; }
    for (const suffix of suffixes) {
      const candidate = path.join(dir, name + suffix);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

/**
 * Resolve a config-supplied CLI command to the canonical executable path
 * that may be spawned, or throw an `Execution denied` Error. Callers spawn
 * the RETURNED path, never the raw config value.
 */
export function resolveCliExecutable(
  command: string,
  options: ResolveCliExecutableOptions
): string {
  const env = options.env ?? process.env;
  const raw = (command || '').trim();
  if (!raw) {
    throw new Error('Execution denied: empty CLI command.');
  }

  const base = path.basename(raw);
  if (!isAllowedCliBasename(base, options.allowedBasenames)) {
    throw new Error(`Execution denied: '${base}' is not an authorized CLI binary.`);
  }

  const hasSeparator = raw.includes('/') || raw.includes('\\');
  const candidate = hasSeparator ? path.resolve(raw) : findOnPath(raw, env);
  if (!candidate) {
    throw new Error(`Execution denied: CLI binary '${base}' was not found on PATH.`);
  }

  let resolved: string;
  try {
    resolved = fs.realpathSync(candidate);
  } catch {
    throw new Error(`Execution denied: CLI binary '${base}' does not exist at '${candidate}'.`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Execution denied: CLI binary '${base}' does not exist at '${resolved}'.`);
  }
  if (!stat.isFile()) {
    throw new Error(`Execution denied: '${resolved}' is not a file.`);
  }
  try {
    fs.accessSync(resolved, fs.constants.X_OK);
  } catch {
    throw new Error(`Execution denied: '${resolved}' is not executable.`);
  }
  // The interpreter already running this process is trusted by
  // definition — if it could be replaced, we are already compromised.
  // Toolcache installs (GitHub-hosted runners) are group/world-writable
  // and owned by a third uid, yet spawning process.execPath as a CLI
  // (ACP/Multica harnesses) must work there.
  let isOwnInterpreter = false;
  try {
    isOwnInterpreter = resolved === fs.realpathSync(process.execPath);
  } catch {}
  if (!isOwnInterpreter && writableByOthers(stat)) {
    throw new Error(`Execution denied: '${resolved}' is group/world-writable and not owned by the current user or root.`);
  }

  const deniedDirs = [
    ...getDeniedCliDirs(env),
    ...(options.extraDeniedDirs ?? []).map(canonicalDir)
  ];
  for (const dir of deniedDirs) {
    if (isInsideDir(resolved, dir)) {
      throw new Error(
        `Execution denied: '${resolved}' resolves into '${dir}', a world-writable or config-controlled location.`
      );
    }
  }

  // M23: re-check basename on the realpath (symlink agy -> /evil/payload
  // must not pass on the link name alone). Versioned suffixes allowed.
  // Runs after the denied-dir check so a symlink into /tmp reports the
  // location problem, not just the target's name.
  const resolvedBase = path.basename(resolved);
  const baseOk = isAllowedCliBasename(resolvedBase, options.allowedBasenames);
  if (!baseOk) {
    throw new Error(`Execution denied: '${resolved}' resolves to unauthorized binary '${resolvedBase}'.`);
  }

  return resolved;
}

/** Non-throwing variant for probe/discovery paths that fall back gracefully. */
export function tryResolveCliExecutable(
  command: string,
  options: ResolveCliExecutableOptions
): string | null {
  try {
    return resolveCliExecutable(command, options);
  } catch {
    return null;
  }
}

/**
 * Resolve the system `git` binary for adapter-internal use (the cai
 * harness's diff capture). Unlike config-supplied CLIs, git is chosen
 * by the adapter itself — no config value names it — so the M23
 * realpath basename re-check does not apply: distro alternatives,
 * Nix, and wrapper installs legitimately resolve `git` to a
 * differently-named target. The location discipline still applies:
 * PATH lookup skips group/world-writable dirs, the resolved file must
 * exist, be executable, not be writable by others, and not live in a
 * denied directory. Returns null when git is unavailable (callers
 * degrade honestly instead of failing the dispatch).
 */
export function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidate = findOnPath('git', env);
  if (!candidate) return null;
  let resolved: string;
  try {
    resolved = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  try {
    fs.accessSync(resolved, fs.constants.X_OK);
  } catch {
    return null;
  }
  if (writableByOthers(stat)) return null;
  for (const dir of getDeniedCliDirs(env)) {
    if (isInsideDir(resolved, dir)) return null;
  }
  // Return the PATH candidate, not the realpath: wrapper installs
  // dispatch on argv[0] basename, so spawning the resolved target
  // under its own name breaks them. Location/writability were
  // validated on the resolved path above.
  return candidate;
}

export interface RamalamaCliModel {
  name: string;
  id?: string;
  size?: number | string;
  modified?: string;
}

export interface RamalamaCliContainer {
  name: string;
  image: string;
  status: string;
  ports?: string;
}

export interface RamalamaCliInspectionResult {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  models: RamalamaCliModel[];
  containers: RamalamaCliContainer[];
}

export function parseRamalamaListJson(raw: string): RamalamaCliModel[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.models)
      ? parsed.models
      : [];
    const results: RamalamaCliModel[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || item.model || item.id || '').trim();
      if (!name) continue;
      results.push({
        name,
        ...(item.id ? { id: String(item.id) } : {}),
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(item.modified || item.modified_at
          ? { modified: String(item.modified || item.modified_at) }
          : {}),
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function parseRamalamaContainersJson(raw: string): RamalamaCliContainer[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.containers)
      ? parsed.containers
      : [];
    const results: RamalamaCliContainer[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rawNames = item.Names ?? item.names ?? item.name ?? item.Id ?? item.id ?? '';
      const name = Array.isArray(rawNames) ? String(rawNames[0] || '') : String(rawNames || '');
      const image = String(item.Image ?? item.image ?? '').trim();
      const status = String(item.Status ?? item.State ?? item.status ?? 'unknown').trim();
      const portsRaw = item.Ports ?? item.ports;
      const ports = Array.isArray(portsRaw)
        ? portsRaw
            .map((p: any) =>
              typeof p === 'object' && p !== null
                ? `${p.host_port || p.hostPort || ''}:${p.container_port || p.containerPort || ''}`
                : String(p)
            )
            .filter(Boolean)
            .join(', ')
        : typeof portsRaw === 'string'
        ? portsRaw
        : undefined;
      if (!name && !image) continue;
      results.push({
        name: name || image,
        image,
        status,
        ...(ports ? { ports } : {}),
      });
    }
    return results;
  } catch {
    return [];
  }
}

function runExecFileSafe(
  binary: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv
): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env },
      (err, stdout) => {
        if (err) {
          resolve('');
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

/**
 * Safely inspects a locally installed `ramalama` CLI using `resolveCliExecutable`
 * and `execFile` (no shell interpolation) to discover pulled OCI models and
 * active containers even when `ramalama serve` is not yet listening on HTTP.
 */
export async function inspectRamalamaCli(options?: {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<RamalamaCliInspectionResult> {
  const env = options?.env ?? process.env;
  const timeoutMs = options?.timeoutMs ?? 4000;
  const binaryPath = tryResolveCliExecutable('ramalama', {
    allowedBasenames: RAMALAMA_CLI_BINARIES,
    env,
  });

  if (!binaryPath) {
    return {
      installed: false,
      models: [],
      containers: [],
    };
  }

  const childEnv = buildChildEnv();
  if (env.PATH) childEnv.PATH = env.PATH;
  if (env.HOME) childEnv.HOME = env.HOME;
  const [versionOut, listOut, containersOut] = await Promise.all([
    runExecFileSafe(binaryPath, ['--version'], timeoutMs, childEnv),
    runExecFileSafe(binaryPath, ['list', '--json'], timeoutMs, childEnv),
    runExecFileSafe(binaryPath, ['containers', '--json'], timeoutMs, childEnv),
  ]);

  const version = versionOut.trim().split(/\r?\n/)[0]?.trim() || undefined;
  const models = parseRamalamaListJson(listOut);
  const containers = parseRamalamaContainersJson(containersOut);

  return {
    installed: true,
    binaryPath,
    ...(version ? { version } : {}),
    models,
    containers,
  };
}
