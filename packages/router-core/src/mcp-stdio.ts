#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Eluvix, getAppPaths, type RouterConfig } from './index.js';
import {
  validateUpstreamHttpEndpoint,
  validateUpstreamHttpEndpointLexical,
} from './ssrf-guard.js';
import { handleEluvixMcpPayload } from './mcp-server.js';
import { readCappedText } from './fetch-policy.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';

export const DEFAULT_STDIO_MAX_CONCURRENT = 16;

export interface StdioCliOptions {
  configPath?: string;
  userId: string;
  remoteUrl?: string;
  apiKey?: string;
  fallbackLocal: boolean;
}

export interface RunStdioServerOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  baseHops?: number;
  maxConcurrent?: number;
  mediaSandboxDir?: string;
}

export function parseStdioCliOptions(argv: string[] = process.argv.slice(2)): StdioCliOptions {
  let configPath = process.env.ELUVIX_CONFIG_PATH || undefined;
  let userId = process.env.ELUVIX_USER_ID || 'default';
  let remoteUrl = process.env.ELUVIX_MCP_REMOTE_URL || undefined;
  let apiKey = process.env.ELUVIX_API_KEY || undefined;
  if (!apiKey && process.env.ELUVIX_API_KEY_FILE) {
    try { apiKey = fs.readFileSync(process.env.ELUVIX_API_KEY_FILE, 'utf8').trim() || undefined; } catch {}
  }
  let fallbackLocal = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg === '--user' && argv[i + 1]) {
      userId = argv[++i];
    } else if (arg === '--remote' && argv[i + 1]) {
      remoteUrl = argv[++i];
    } else if (arg === '--api-key') {
      throw new Error('--api-key on argv leaks via process listing; use ELUVIX_API_KEY or ELUVIX_API_KEY_FILE');
    } else if (arg === '--fallback-local') {
      fallbackLocal = true;
    }
  }

  if (remoteUrl) {
    // Sync CLI arg parsing cannot await the DNS-aware validator; the
    // lexical check applies here. The URL is re-validated DNS-aware in
    // forwardPayloadToRemote before the fetch.
    const check = validateUpstreamHttpEndpointLexical(remoteUrl, { allowLoopbackAndLan: true });
    if (!check.ok) {
      throw new Error(`Invalid --remote MCP gateway URL ("${remoteUrl}"): ${check.reason}`);
    }
  }

  return { configPath, userId, remoteUrl, apiKey, fallbackLocal };
}

function defaultStdioRouterConfig(): RouterConfig {
  return {
    egressPolicy: 'local-only',
    upstreams: [
      {
        id: 'local-lemonade',
        name: 'Lemonade Router',
        type: 'lemonade',
        endpoint: 'http://127.0.0.1:13305',
        priority: 30,
        models: ['*'],
        capabilities: ['vision'],
        costPer1kTokens: 0,
      },
      {
        id: 'local-ollama',
        name: 'Local Ollama',
        type: 'ollama',
        endpoint: 'http://127.0.0.1:11434',
        priority: 20,
        models: ['*'],
        costPer1kTokens: 0,
      },
    ],
  };
}

/**
 * Caches parsed RouterConfig and Eluvix instance by config file path, mtimeMs, and size
 * so responseCache, requestCounts, and roundRobinIndex persist across MCP requests while
 * automatically hot-reloading whenever `config.json` changes on disk.
 */
export class StdioRouterCache {
  private readonly explicitPath?: string;
  private readonly writeWarning: (msg: string) => void;
  private cached: {
    targetPath: string;
    mtimeMs: number;
    size: number;
    config: RouterConfig;
    router: Eluvix;
  } | null = null;

  constructor(explicitPath?: string, writeWarning?: (msg: string) => void) {
    this.explicitPath = explicitPath;
    this.writeWarning = writeWarning || ((m) => process.stderr.write(`${m}\n`));
  }

  public resolveTargetPath(): string {
    return (
      this.explicitPath ||
      process.env.ELUVIX_CONFIG_PATH ||
      path.join(getAppPaths('eluvix').configDir, 'config.json')
    );
  }

  public getRouterAndConfig(): { config: RouterConfig; router: Eluvix } {
    const targetPath = this.resolveTargetPath();
    let stat: fs.Stats | null = null;
    try {
      if (fs.existsSync(targetPath)) {
        stat = fs.statSync(targetPath);
      }
    } catch {
      stat = null;
    }

    const mtimeMs = stat ? stat.mtimeMs : -1;
    const size = stat ? stat.size : -1;

    if (
      this.cached &&
      this.cached.targetPath === targetPath &&
      this.cached.mtimeMs === mtimeMs &&
      this.cached.size === size
    ) {
      return { config: this.cached.config, router: this.cached.router };
    }

    let config: RouterConfig | null = null;
    if (stat) {
      try {
        const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.upstreams)) {
          if (
            parsed.egressPolicy !== undefined &&
            parsed.egressPolicy !== 'local-only' &&
            parsed.egressPolicy !== 'allow-egress'
          ) {
            this.writeWarning(
              `[eluvix-mcp] Warning: invalid egressPolicy ${JSON.stringify(parsed.egressPolicy)} in ${targetPath}; forcing local-only`
            );
            parsed.egressPolicy = 'local-only';
          }
          config = parsed as RouterConfig;
        }
      } catch (err: any) {
        this.writeWarning(`[eluvix-mcp] Warning: failed to parse ${targetPath}: ${err?.message}`);
      }
    }

    if (!config) {
      config = defaultStdioRouterConfig();
    }

    const router = new Eluvix(config);
    this.cached = { targetPath, mtimeMs, size, config, router };
    return { config, router };
  }
}

function getRequestId(payload: unknown): string | number | null {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const id = (payload as Record<string, any>).id;
    if (typeof id === 'string' || typeof id === 'number') return id;
  }
  return null;
}

function isCancelledNotification(payload: unknown): string | number | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const msg = payload as Record<string, any>;
  if (msg.method === 'notifications/cancelled' && msg.id === undefined) {
    const reqId = msg.params?.requestId;
    if (typeof reqId === 'string' || typeof reqId === 'number') {
      return reqId;
    }
  }
  return null;
}

async function forwardPayloadToRemote(
  payload: unknown,
  opts: {
    remoteUrl: string;
    apiKey?: string;
    hops: number;
    signal: AbortSignal;
    fetchImpl: typeof fetch;
  }
): Promise<unknown | null> {
  // M7: DNS-aware validation before the credential-bearing POST — the
  // parse-time check is lexical only, and a DNS name resolving to a
  // metadata address must not receive the MCP apiKey.
  const remoteCheck = await validateUpstreamHttpEndpoint(opts.remoteUrl, {
    allowLoopbackAndLan: true,
  });
  if (!remoteCheck.ok) {
    throw new Error(
      `Refusing to forward MCP payload to remote gateway: ${remoteCheck.reason || 'blocked SSRF or cloud metadata target'}`
    );
  }
  const doFetch = opts.fetchImpl === globalThis.fetch
    ? (u: string, i?: RequestInit) => fetchWithPinnedDnsAndRedirects(u, { ...(i || {}), allowLoopbackAndLan: true })
    : opts.fetchImpl;
  const res = await doFetch(opts.remoteUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-eluvix-hops': String(opts.hops),
      ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: opts.signal,
  });

  if (res.status === 202 || res.status === 204) {
    return null;
  }

  const contentType = res.headers.get('content-type') || '';
  const raw = await readCappedText(res);
  if (!raw.trim()) {
    return null;
  }

  if (contentType.includes('text/event-stream')) {
    const frames: unknown[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        frames.push(JSON.parse(dataStr));
      } catch {}
    }
    if (frames.length === 1) return frames[0];
    if (frames.length > 1) return frames;
    return null;
  }

  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {}

  if (!res.ok) {
    if (parsed && typeof parsed === 'object' && 'jsonrpc' in parsed) {
      return parsed;
    }
    const reqId = getRequestId(payload);
    if (Array.isArray(payload) || reqId !== null) {
      return {
        jsonrpc: '2.0',
        id: reqId,
        error: {
          code: -32000,
          message: parsed?.error?.message || `Remote MCP HTTP ${res.status}`,
        },
      };
    }
    return null;
  }

  return parsed;
}

export async function runEluvixMcpStdioServer(
  argv: string[] = process.argv.slice(2),
  ioOptions?: RunStdioServerOptions
): Promise<void> {
  const stdin = ioOptions?.stdin ?? process.stdin;
  const stdout = ioOptions?.stdout ?? process.stdout;
  const stderr = ioOptions?.stderr ?? process.stderr;
  const fetchImpl = ioOptions?.fetchImpl ?? globalThis.fetch;
  const maxConcurrent = Math.max(1, ioOptions?.maxConcurrent ?? DEFAULT_STDIO_MAX_CONCURRENT);
  const baseHops =
    ioOptions?.baseHops !== undefined
      ? Math.max(0, ioOptions.baseHops)
      : Math.max(0, parseInt(process.env.ELUVIX_HOPS || '0', 10) || 0);

  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
  };

  // Redirect console.log / info / warn / debug to stderr so stdout remains pure JSON-RPC 2.0 NDJSON
  const writeStderr = (...args: unknown[]) => {
    try {
      stderr.write(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
    } catch {}
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.warn = writeStderr;
  console.debug = writeStderr;

  try {
    const cli = parseStdioCliOptions(argv);
    const routerCache = new StdioRouterCache(cli.configPath, writeStderr);

    let stdoutClosed = false;
    const inFlight = new Map<string | number, AbortController>();
    const pendingTasks = new Set<Promise<void>>();

    // Simple FIFO concurrency semaphore so a burst of slow model calls stays bounded
    // while lightweight requests/pings execute immediately in parallel under the cap.
    let activeWorkers = 0;
    const waiters: Array<() => void> = [];
    const acquireSlot = async () => {
      if (activeWorkers < maxConcurrent) {
        activeWorkers++;
        return;
      }
      if (waiters.length >= maxConcurrent * 4) {
        throw new Error('MCP stdio pending queue full');
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
      activeWorkers++;
    };
    const releaseSlot = () => {
      activeWorkers = Math.max(0, activeWorkers - 1);
      const next = waiters.shift();
      if (next) next();
    };

    const safeWriteStdout = (line: string) => {
      if (stdoutClosed || (stdout as any).destroyed || (stdout as any).writableEnded) {
        return;
      }
      try {
        stdout.write(line);
      } catch (err: any) {
        if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
          stdoutClosed = true;
        }
      }
    };

    const rl = readline.createInterface({
      input: stdin,
      crlfDelay: Infinity,
    });

    const onStdoutError = (err: any) => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
        stdoutClosed = true;
        for (const ctrl of inFlight.values()) {
          try { ctrl.abort(); } catch {}
        }
        try { rl.close(); } catch {}
        if (!ioOptions?.stdout && stdout === process.stdout) {
          queueMicrotask(() => process.exit(0));
        }
      }
    };
    stdout.on('error', onStdoutError);

    const handleLine = async (rawLine: string) => {
      if (rawLine.length > 10 * 1024 * 1024) {
        safeWriteStdout(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request line exceeds 10MB cap' } }) + '\n');
        return;
      }
      const trimmed = rawLine.trim();
      if (!trimmed || stdoutClosed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        safeWriteStdout(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
          }) + '\n'
        );
        return;
      }

      const cancelledId = isCancelledNotification(parsed);
      if (cancelledId !== null) {
        const target = inFlight.get(cancelledId);
        if (target) {
          target.abort();
        }
        return;
      }

      const reqId = getRequestId(parsed);
      const controller = new AbortController();
      if (reqId !== null) {
        inFlight.set(reqId, controller);
      }

      try {
        await acquireSlot();
      } catch {
        if (reqId !== null) {
          safeWriteStdout(JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { code: -32000, message: 'MCP stdio pending queue full' } }) + '\n');
          inFlight.delete(reqId);
        }
        return;
      }
      try {
        if (controller.signal.aborted || stdoutClosed) return;

        let response: unknown | null = null;
        if (cli.remoteUrl) {
          try {
            response = await forwardPayloadToRemote(parsed, {
              remoteUrl: cli.remoteUrl,
              apiKey: cli.apiKey,
              hops: baseHops,
              signal: controller.signal,
              fetchImpl,
            });
          } catch (err: any) {
            if (controller.signal.aborted) return;
            if (cli.fallbackLocal) {
              writeStderr(
                `[eluvix-mcp] Remote gateway unreachable (${err?.message || err}); falling back to in-process router-core.`
              );
              const { config, router } = routerCache.getRouterAndConfig();
              response = await handleEluvixMcpPayload(parsed, {
                router,
                config,
                scope: { userId: cli.userId, origin: 'client' },
                hops: baseHops,
                signal: controller.signal,
                allowLocalFileIo: Boolean(ioOptions?.mediaSandboxDir) || process.env.ELUVIX_MCP_ALLOW_LOCAL_FILE_IO === '1',
                mediaSandboxDir: ioOptions?.mediaSandboxDir,
              });
            } else if (Array.isArray(parsed) || reqId !== null) {
              response = {
                jsonrpc: '2.0',
                id: reqId,
                error: {
                  code: -32000,
                  message: `Remote MCP gateway error (${cli.remoteUrl}): ${err?.message || 'Request failed'}`,
                },
              };
            }
          }
        } else {
          const { config, router } = routerCache.getRouterAndConfig();
          response = await handleEluvixMcpPayload(parsed, {
            router,
            config,
            scope: { userId: cli.userId, origin: 'client' },
            hops: baseHops,
            signal: controller.signal,
            allowLocalFileIo: Boolean(ioOptions?.mediaSandboxDir) || process.env.ELUVIX_MCP_ALLOW_LOCAL_FILE_IO === '1',
            mediaSandboxDir: ioOptions?.mediaSandboxDir,
          });
        }

        if (controller.signal.aborted || stdoutClosed) return;
        if (response !== null) {
          safeWriteStdout(JSON.stringify(response) + '\n');
        }
      } finally {
        releaseSlot();
        if (reqId !== null && inFlight.get(reqId) === controller) {
          inFlight.delete(reqId);
        }
      }
    };

    try {
      await new Promise<void>((resolve) => {
        let closed = false;
        const maybeResolve = () => {
          if (closed && pendingTasks.size === 0) {
            resolve();
          }
        };

        rl.on('line', (line) => {
          if (stdoutClosed) return;
          const task = handleLine(line).finally(() => {
            pendingTasks.delete(task);
            maybeResolve();
          });
          pendingTasks.add(task);
        });

        rl.on('close', () => {
          closed = true;
          maybeResolve();
        });
      });
    } finally {
      stdout.off('error', onStdoutError);
    }
  } finally {
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.warn = origConsole.warn;
    console.debug = origConsole.debug;
  }
}

/**
 * Whether this module was executed directly as the MCP stdio server.
 *
 * Matches both the source/built filename (`mcp-stdio.ts`, `mcp-stdio.js`)
 * and the installed bin name (`eluvix-mcp`, declared in package.json).
 * The bin form matters: when the kernel executes the bin via its shebang,
 * `process.argv[1]` is the bin path (`/usr/bin/eluvix-mcp`), not the
 * `dist/mcp-stdio.js` path — matching only the filename silently exits 0
 * without starting the server, which is exactly how a Multica agent's
 * stdio MCP server dies on first spawn.
 */
export function isMcpStdioDirectExecution(argv1: unknown): boolean {
  return (
    typeof argv1 === 'string' &&
    Boolean(argv1) &&
    /(?:mcp-stdio(?:\.[cm]?[jt]s)?|eluvix-mcp)$/.test(argv1)
  );
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  isMcpStdioDirectExecution(process.argv[1]);

if (isDirectExecution) {
  runEluvixMcpStdioServer().catch((err) => {
    process.stderr.write(`[eluvix-mcp] Fatal error: ${err?.message || err}\n`);
    process.exit(1);
  });
}
