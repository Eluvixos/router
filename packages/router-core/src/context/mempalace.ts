import type { ChatMessage } from '../index.js';
import {
  assertProviderEndpointAllowed,
  type ContextProvider,
  type MemoryConfig,
  type RecallBlock,
  type RecallResult,
  type RequestScope,
  recallCapturedAt
} from './types.js';
import { readCappedText } from '../fetch-policy.js';
import { fetchWithPinnedDnsAndRedirects } from '../pinned-fetch.js';
import { resolveUpstreamSecretSync } from '../secrets.js';

/**
 * MemPalace memory provider (PROTOTYPE — local only, no live hub was
 * available in the VM at authoring time; verified against a stub MCP
 * hub in mempalace-provider.test.ts, not against a real `mempalace
 * serve` instance).
 *
 * MemPalace (MemPalace/mempalace, MIT) is a local-first, verbatim
 * memory system: conversation turns are stored as verbatim text in
 * drawers, organised into wings (a project / person) and rooms (a
 * session / topic), and recalled with hybrid semantic + BM25 search.
 * It has NO REST API. Its primary surface is MCP, so this provider
 * speaks MCP Streamable HTTP (JSON-RPC 2.0 over POST) to a locally
 * running hub:
 *
 *   uv tool install mempalace
 *   mempalace serve --host 127.0.0.1 --port 8765
 *
 * Tools used: `mempalace_status` (health), `mempalace_search`
 * (recall), `mempalace_add_drawer` (remember). The hub answers a
 * tools/call with either plain JSON or a text/event-stream (SSE)
 * body; both are parsed here, mirroring the SSE handling in
 * `mcp-stdio.ts` forwardPayloadToRemote (Accept:
 * `application/json, text/event-stream`).
 *
 * ISOLATION LIMITATION — MemPalace has no per-user RBAC: multi-user
 * isolation is separate palace paths / wings, not a server-side
 * access check. So by default every Eluvix user gets their OWN wing
 * (`eluvix-<user>-<context>`, see mempalaceWingForScope) and recall
 * is wing-scoped server-side AND re-checked client-side below
 * (audit H-9 defense in depth). Never point two users at one wing
 * unless an operator deliberately opts in via
 * `MemoryConfig.mempalace.wing` — that override is a shared wing by
 * design, and anything filed there is visible to every user of it.
 *
 * SUPERSESSION LIMITATION — MemPalace drawers are append-only and
 * never supersede: a corrected fact is filed alongside the old one
 * and both can be recalled. For facts that change over time, Graphiti
 * (temporal graph) stays the better provider.
 *
 * Server-only module: imports node fetch helpers only through
 * router-core server modules (fetch-policy / pinned-fetch / secrets),
 * never `node:*` directly, and is not imported by browser code.
 * The MemoryNode editor component only stores the provider name and
 * endpoint string; the provider itself runs server-side.
 */
export const MEMPALACE_DEFAULT_ENDPOINT = 'http://127.0.0.1:8765/mcp';
export const MEMPALACE_PROTOCOL_VERSION = '2025-06-18';

/** Slugify one wing/room segment: lowercase, non-alphanumerics to '-'. */
export function mempalaceSlug(value: string): string {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'default';
}

/**
 * Wing for a request scope. Default: `eluvix-<user>-<context>`, where
 * context is agentId, else personaId, else 'shared' — so a persona /
 * agent (e.g. secretary) gets its own wing per user, and two users
 * never share a wing by default. An explicit
 * `config.mempalace.wing` overrides this with a deliberately shared
 * wing (see the isolation note above).
 */
export function mempalaceWingForScope(
  scope: RequestScope,
  config: MemoryConfig = {}
): string {
  const override = (config.mempalace?.wing || '').trim();
  if (override) return mempalaceSlug(override);
  const context = scope.agentId || scope.personaId || 'shared';
  return `eluvix-${mempalaceSlug(scope.userId || 'default')}-${mempalaceSlug(context)}`;
}

/** Room for a request scope: session slug, else 'general'. */
export function mempalaceRoomForScope(
  scope: RequestScope,
  config: MemoryConfig = {}
): string {
  const override = (config.mempalace?.room || '').trim();
  if (override) return mempalaceSlug(override).slice(0, 64) || 'general';
  if (scope.sessionId) return mempalaceSlug(scope.sessionId).slice(0, 64) || 'general';
  return 'general';
}

/**
 * Resolve the hub endpoint. Precedence: explicit config.endpoint,
 * MEMPALACE_ENDPOINT env, default `http://127.0.0.1:8765/mcp`. A bare
 * host (no path) gets `/mcp` appended, since `mempalace serve`
 * exposes the hub at that path.
 */
export function resolveMemPalaceEndpoint(config: MemoryConfig = {}): string {
  const fromConfig = (config.endpoint || '').trim();
  const fromEnv = (process.env.MEMPALACE_ENDPOINT || '').trim();
  let endpoint = (fromConfig || fromEnv || MEMPALACE_DEFAULT_ENDPOINT).replace(/\/+$/, '');
  try {
    const url = new URL(endpoint);
    if (!url.pathname || url.pathname === '/') endpoint = `${endpoint}/mcp`;
  } catch {
    // Invalid URL: leave it for assertProviderEndpointAllowed to reject.
  }
  return endpoint;
}

function extractText(msg: ChatMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter(p => p.type === 'text')
      .map(p => (p as { type: 'text'; text: string }).text)
      .join('\n');
  }
  return '';
}

export class MemPalaceContextProvider implements ContextProvider {
  public readonly id = 'mempalace';
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly config: MemoryConfig;
  /** Last health() outcome, so the down-guidance is logged once per outage. */
  private lastHealth: boolean | undefined = undefined;
  /** MCP session id captured from the initialize response, if any. */
  private sessionId: string | undefined = undefined;
  /** In-flight / completed initialize handshake, shared across calls. */
  private initPromise: Promise<void> | null = null;
  private nextRequestId = 1;

  constructor(config: MemoryConfig = {}) {
    this.config = config;
    this.endpoint = resolveMemPalaceEndpoint(config);
    // H-9/M-18: refuse remote plaintext endpoints at construction.
    assertProviderEndpointAllowed(this.endpoint, 'MemPalace');
    this.apiKey =
      resolveUpstreamSecretSync(config.apiKey) ||
      process.env.MEMPALACE_API_KEY ||
      process.env.MEMPALACE_MCP_HTTP_TOKEN ||
      undefined;
    this.timeoutMs = config.recallTimeoutMs ?? 1500;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // Same dual Accept as mcp-stdio.ts: Streamable-HTTP servers may
      // answer a POST with plain JSON or an SSE stream.
      Accept: 'application/json, text/event-stream',
      ...extra
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }
    return headers;
  }

  /**
   * Parse one MCP Streamable-HTTP response body: plain JSON, or
   * text/event-stream (`data:` lines, one JSON-RPC message each).
   * Returns the last JSON-RPC response message found, or null for an
   * empty / 202-accepted body (notifications).
   */
  private parseMcpResponse(raw: string, contentType: string): any | null {
    const trimmed = (raw || '').trim();
    if (!trimmed) return null;
    if (contentType.includes('text/event-stream')) {
      let last: any | null = null;
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const dataStr = t.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        try {
          last = JSON.parse(dataStr);
        } catch {
          // Ignore malformed SSE frames; a later frame may be valid.
        }
      }
      return last;
    }
    return JSON.parse(trimmed);
  }

  /** POST one JSON-RPC message and return the parsed response (or null). */
  private async postJsonRpc(
    payload: Record<string, any>,
    signal: AbortSignal,
    timeoutMs: number
  ): Promise<{ parsed: any | null; status: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error('MemPalace request aborted');
    }
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetchWithPinnedDnsAndRedirects(this.endpoint, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const sessionHeader = res.headers.get('mcp-session-id');
      if (sessionHeader) this.sessionId = sessionHeader;
      if (res.status === 202 || res.status === 204) return { parsed: null, status: res.status };
      const raw = await readCappedText(res);
      const parsed = this.parseMcpResponse(raw, res.headers.get('content-type') || '');
      return { parsed, status: res.status };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Run the MCP initialize handshake once; notifications/initialized after. */
  private ensureInitialized(signal: AbortSignal): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const id = this.nextRequestId++;
        const { parsed, status } = await this.postJsonRpc(
          {
            jsonrpc: '2.0',
            id,
            method: 'initialize',
            params: {
              protocolVersion: MEMPALACE_PROTOCOL_VERSION,
              capabilities: {},
              clientInfo: { name: 'eluvix', version: '1.0.0' }
            }
          },
          signal,
          this.timeoutMs
        );
        if (status >= 400) {
          throw new Error(`MemPalace initialize returned HTTP ${status}`);
        }
        if (parsed?.error) {
          throw new Error(
            `MemPalace initialize failed: ${parsed.error.message || JSON.stringify(parsed.error)}`
          );
        }
        // notifications/initialized: no id, no response expected.
        try {
          await this.postJsonRpc(
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            signal,
            this.timeoutMs
          );
        } catch {
          // A hub that 404s/ignores the notification is still usable.
        }
      })().catch((err) => {
        // Handshake failed: drop the cached promise so the next call
        // retries instead of permanently caching a dead session.
        this.initPromise = null;
        this.sessionId = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  /**
   * Call one MCP tool and return its decoded result payload. The tool
   * result is usually `{ content: [{ type: 'text', text: '<json>' }] }`
   * (or `structuredContent` on newer servers); the text is parsed as
   * JSON when it parses, otherwise returned as-is.
   */
  private async callTool(
    name: string,
    args: Record<string, any>,
    signal: AbortSignal,
    timeoutMs: number
  ): Promise<any> {
    await this.ensureInitialized(signal);
    const attempt = async (retried: boolean): Promise<any> => {
      const id = this.nextRequestId++;
      const { parsed, status } = await this.postJsonRpc(
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args }
        },
        signal,
        timeoutMs
      );
      if (status === 404 && this.sessionId && !retried) {
        // Session expired server-side: re-handshake once and retry.
        this.sessionId = undefined;
        this.initPromise = null;
        await this.ensureInitialized(signal);
        return attempt(true);
      }
      if (status >= 400) {
        throw new Error(`MemPalace ${name} returned HTTP ${status}`);
      }
      if (!parsed) throw new Error(`MemPalace ${name} returned an empty response`);
      if (parsed.error) {
        throw new Error(
          `MemPalace ${name} failed: ${parsed.error.message || JSON.stringify(parsed.error)}`
        );
      }
      const result = parsed.result;
      if (!result) throw new Error(`MemPalace ${name} returned no result`);
      if (result.isError) {
        const text = Array.isArray(result.content)
          ? result.content.map((c: any) => String(c?.text || '')).join('\n')
          : '';
        throw new Error(`MemPalace ${name} failed: ${text || 'tool reported isError'}`);
      }
      if (result.structuredContent !== undefined) return result.structuredContent;
      if (Array.isArray(result.content) && result.content.length > 0) {
        const text = result.content
          .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
          .join('\n')
          .trim();
        if (!text) return result;
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
      return result;
    };
    return attempt(false);
  }

  private downGuidance(cause: string): string {
    return (
      `[MemPalaceContextProvider] hub is not healthy at ${this.endpoint} (${cause}). ` +
      `The MemPalace hub must already be running — install it (\`uv tool install mempalace\`) ` +
      `and start it (\`mempalace serve --host 127.0.0.1 --port 8765\`), or set the ` +
      `memory endpoint to the hub URL (config endpoint or MEMPALACE_ENDPOINT). ` +
      `Recall returns nothing until it answers.`
    );
  }

  public async health(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      await this.callTool('mempalace_status', {}, controller.signal, 2000);
      if (this.lastHealth !== true) this.lastHealth = true;
      return true;
    } catch (err: any) {
      if (this.lastHealth !== false) {
        console.warn(this.downGuidance(err?.message || 'unreachable'));
      }
      this.lastHealth = false;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public async recall(
    query: string,
    scope: RequestScope,
    budgetTokens: number,
    signal?: AbortSignal
  ): Promise<RecallResult> {
    const start = Date.now();
    const trimmed = (query || '').trim();
    if (!trimmed) {
      return { blocks: [], tokenEstimate: 0, provider: this.id, latencyMs: 0 };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { blocks: [], tokenEstimate: 0, provider: this.id, latencyMs: 0 };
      }
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    try {
      const wing = mempalaceWingForScope(scope, this.config);
      const data: any = await this.callTool(
        'mempalace_search',
        { query: trimmed, wing, limit: 8 },
        controller.signal,
        this.timeoutMs
      );
      const allItems: any[] = Array.isArray(data?.results)
        ? data.results
        : Array.isArray(data)
          ? data
          : [];

      // Audit H-9: never trust the server to have scoped the search to
      // the requesting wing. Drop any entry whose wing is present and
      // names a different wing. Entries with NO wing field are kept but
      // counted as unattributed (the count is logged, never the content).
      let foreignDropped = 0;
      let unattributed = 0;
      const rawItems = allItems.filter((entry) => {
        const owner = entry?.wing;
        if (owner != null && String(owner) !== '') {
          if (String(owner) !== wing) {
            foreignDropped++;
            return false;
          }
          return true;
        }
        unattributed++;
        return true;
      });
      if (foreignDropped > 0 || unattributed > 0) {
        console.log(
          `[MemPalaceContextProvider] recall wing filter: dropped ${foreignDropped} foreign-wing, kept ${unattributed} unattributed (no wing field) of ${allItems.length} returned`
        );
      }

      const blocks: RecallBlock[] = [];
      let usedTokens = 0;
      const maxTokens = Math.max(64, budgetTokens || 800);

      for (const entry of rawItems) {
        const text = String(entry?.text || entry?.content || entry?.memory || '').trim();
        if (!text) continue;
        const est = Math.max(1, Math.ceil(text.length / 4));
        if (usedTokens + est > maxTokens) {
          if (blocks.length === 0) {
            const sliced = text.slice(0, maxTokens * 4);
            blocks.push({
              uri: mempalaceEntryUri(entry, wing),
              text: sliced,
              score: typeof entry?.similarity === 'number' ? entry.similarity : undefined,
              level: 'L1',
              capturedAt: recallCapturedAt(entry)
            });
            usedTokens += Math.ceil(sliced.length / 4);
          }
          break;
        }
        blocks.push({
          uri: mempalaceEntryUri(entry, wing),
          text,
          score: typeof entry?.similarity === 'number' ? entry.similarity : undefined,
          level: 'L1',
          capturedAt: recallCapturedAt(entry)
        });
        usedTokens += est;
      }

      return {
        blocks,
        tokenEstimate: usedTokens,
        provider: this.id,
        latencyMs: Date.now() - start
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async remember(
    turn: { user: ChatMessage; assistant: string },
    scope: RequestScope
  ): Promise<void> {
    const userText = extractText(turn.user).trim();
    const assistantText = (turn.assistant || '').trim();
    if (!userText && !assistantText) return;

    const wing = mempalaceWingForScope(scope, this.config);
    const room = mempalaceRoomForScope(scope, this.config);
    const userId = scope.userId || 'default';
    // Verbatim, labelled turn text — MemPalace stores verbatim by
    // design; no extraction or summarisation happens here.
    const content = `User: ${userText}\nAssistant: ${assistantText}`.trim();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await this.callTool(
        'mempalace_add_drawer',
        {
          wing,
          room,
          content,
          source_file: `eluvix:${userId}`,
          added_by: 'eluvix'
        },
        controller.signal,
        3000
      );
    } catch (err: any) {
      // Fail open with a visible warning (mem0 B-L2): a rejected write
      // must not pass silently, but must not break the chat turn either.
      console.warn(
        `[MemPalaceContextProvider] remember failed: ${err?.message || err}`
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function mempalaceEntryUri(entry: any, wing: string): string | undefined {
  const id = entry?.drawer_id ?? entry?.id;
  if (id !== undefined && id !== null && id !== '') {
    return `mempalace://drawer/${id}`;
  }
  const room = entry?.room;
  if (typeof room === 'string' && room) {
    return `mempalace://${wing}/${room}`;
  }
  return `mempalace://${wing}`;
}
