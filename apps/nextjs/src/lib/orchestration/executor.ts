import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ALLOWED_EXECUTABLES = new Set([
  'k3d',
  'kubectl',
  'helm',
  'docker',
  'bash',
  'node',
  'pnpm'
]);

/**
 * Audit M-12: directories a resolved executable must never come from —
 * world-writable scratch space or locations a config/state channel can
 * write. Mirrors the denied dirs in router-core's `resolveCliExecutable`
 * (cli-exec.ts), which is the same gate this module now follows.
 */
const DENIED_EXECUTABLE_DIRS: readonly string[] = [
  os.tmpdir(),
  '/tmp',
  '/var/tmp',
  '/dev/shm'
];

/** Audit M-12: cap on buffered stdout/stderr each (~1 MB). Past the cap the child is killed. */
export const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;

export interface CommandExecutionResult {
  command: string;
  args: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  success: boolean;
  durationMs: number;
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function findOnPath(name: string): string | null {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(/*turbopackIgnore: true*/ candidate).isFile()) return candidate;
    } catch {
      // Not in this PATH entry; keep looking.
    }
  }
  return null;
}

/**
 * Audit M-12: resolve an allowlisted executable the way router-core's
 * `resolveCliExecutable` does, instead of the old basename-only check
 * that let `/tmp/dropped/docker` (or any path whose basename matched)
 * execute verbatim.
 *
 * 1. The basename must be on the orchestrator allowlist.
 * 2. Bare names resolve via PATH lookup; names containing `/` or `\`
 *    resolve as explicit paths — either way the result is canonicalised
 *    with `realpath`, so a symlink cannot launder a denied location.
 * 3. The file must exist and be executable.
 * 4. The resolved path must not live under a denied directory.
 *
 * Callers spawn the RETURNED path, never the raw config value.
 */
export function resolveAllowedExecutable(executable: string): string {
  const raw = (executable || '').trim();
  if (!raw) {
    throw new Error('Execution denied: empty executable.');
  }
  const baseCmd = path.basename(raw);
  if (!ALLOWED_EXECUTABLES.has(baseCmd)) {
    throw new Error(`Execution denied: '${baseCmd}' is not in the orchestrator allowlist.`);
  }

  const hasSeparator = raw.includes('/') || raw.includes('\\');
  const candidate = hasSeparator ? path.resolve(raw) : findOnPath(raw);
  if (!candidate) {
    throw new Error(`Execution denied: executable '${baseCmd}' was not found on PATH.`);
  }

  let resolved: string;
  try {
    resolved = fs.realpathSync(/*turbopackIgnore: true*/ candidate);
  } catch {
    throw new Error(`Execution denied: executable '${baseCmd}' does not exist at '${candidate}'.`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(/*turbopackIgnore: true*/ resolved);
  } catch {
    throw new Error(`Execution denied: executable '${baseCmd}' does not exist at '${resolved}'.`);
  }
  if (!stat.isFile()) {
    throw new Error(`Execution denied: '${resolved}' is not a file.`);
  }
  try {
    fs.accessSync(/*turbopackIgnore: true*/ resolved, fs.constants.X_OK);
  } catch {
    throw new Error(`Execution denied: '${resolved}' is not executable.`);
  }
  for (const dir of DENIED_EXECUTABLE_DIRS) {
    let canonicalDir = dir;
    try {
      canonicalDir = fs.realpathSync(/*turbopackIgnore: true*/ dir);
    } catch {
      // Directory does not exist; the unresolved path still denies by prefix.
    }
    if (isInsideDir(resolved, canonicalDir)) {
      throw new Error(
        `Execution denied: '${resolved}' resolves into '${canonicalDir}', a world-writable location.`
      );
    }
  }
  return resolved;
}

/**
 * Validates and executes an allowlisted command safely without shell injection.
 */
export async function executeSafeCommand(
  executable: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    /** Cap on buffered stdout/stderr each, in bytes. Defaults to MAX_COMMAND_OUTPUT_BYTES. */
    maxOutputBytes?: number;
  } = {}
): Promise<CommandExecutionResult> {
  const resolvedExecutable = resolveAllowedExecutable(executable);
  const maxOutputBytes = options.maxOutputBytes ?? MAX_COMMAND_OUTPUT_BYTES;

  const startTime = Date.now();
  const timeoutMs = options.timeoutMs || 120000; // 2 minute default timeout

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputOverflowed = false;

    const child = spawn(resolvedExecutable, args, {
      cwd: options.cwd || process.cwd(),
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    const killOnOverflow = () => {
      outputOverflowed = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Child already gone; the close handler settles the result.
      }
    };

    child.stdout.on('data', (data) => {
      if (outputOverflowed) return;
      const text = data.toString();
      stdoutBytes += Buffer.byteLength(text);
      if (stdoutBytes > maxOutputBytes) {
        // Keep only up to the cap, then kill: an unbounded buffer lets a
        // chatty child exhaust the router's memory.
        stdout += text.slice(0, Math.max(0, maxOutputBytes - (stdoutBytes - Buffer.byteLength(text))));
        killOnOverflow();
        return;
      }
      stdout += text;
    });

    child.stderr.on('data', (data) => {
      if (outputOverflowed) return;
      const text = data.toString();
      stderrBytes += Buffer.byteLength(text);
      if (stderrBytes > maxOutputBytes) {
        stderr += text.slice(0, Math.max(0, maxOutputBytes - (stderrBytes - Buffer.byteLength(text))));
        killOnOverflow();
        return;
      }
      stderr += text;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startTime;
      if (outputOverflowed) {
        resolve({
          command: executable,
          args,
          exitCode: -1,
          stdout,
          stderr:
            stderr +
            `\nCommand output exceeded ${maxOutputBytes} bytes; process killed`,
          success: false,
          durationMs
        });
      } else if (timedOut) {
        resolve({
          command: executable,
          args,
          exitCode: -1,
          stdout,
          stderr: stderr + `\nCommand timed out after ${timeoutMs}ms`,
          success: false,
          durationMs
        });
      } else {
        resolve({
          command: executable,
          args,
          exitCode: code ?? 0,
          stdout,
          stderr,
          success: code === 0,
          durationMs
        });
      }
    });
  });
}
