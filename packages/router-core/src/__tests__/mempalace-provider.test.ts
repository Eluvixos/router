import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import {
  MemPalaceContextProvider,
  mempalaceWingForScope,
  mempalaceRoomForScope,
  resolveMemPalaceEndpoint,
  createContextProvider
} from '../index.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

type ToolHandler = (name: string, args: any) => { result: any } | { httpStatus: number; body: any };

/**
 * Stub MemPalace MCP hub (Streamable HTTP). Answers the initialize
 * handshake with an Mcp-Session-Id header, accepts the
 * notifications/initialized notification with 202, and dispatches
 * tools/call to `toolHandler`. When `sse` is true, tools/call answers
 * are sent as text/event-stream (`data:` lines) instead of plain JSON,
 * so both response shapes the provider parses are covered.
 */
function startStubHub(
  toolHandler: ToolHandler,
  opts: { sse?: boolean } = {}
): Promise<{
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        requests.push({
          method: req.method || '',
          url: req.url || '',
          headers: req.headers,
          body
        });
        let payload: any = null;
        try {
          payload = JSON.parse(body);
        } catch {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'bad json' }));
          return;
        }
        if (payload.method === 'initialize') {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Mcp-Session-Id', 'test-session-1');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                serverInfo: { name: 'mempalace', version: '3.13.0' }
              }
            })
          );
          return;
        }
        if (payload.method === 'notifications/initialized') {
          res.statusCode = 202;
          res.end();
          return;
        }
        if (payload.method === 'tools/call') {
          const outcome = toolHandler(payload.params?.name, payload.params?.arguments);
          if ('httpStatus' in outcome) {
            res.statusCode = outcome.httpStatus;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(outcome.body));
            return;
          }
          const response = { jsonrpc: '2.0', id: payload.id, result: outcome.result };
          if (opts.sse) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.end(`data: ${JSON.stringify(response)}\n\n`);
          } else {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(response));
          }
          return;
        }
        res.statusCode = 400;
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32601, message: 'unknown method' } }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

function toolResult(payload: any) {
  return {
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }]
    }
  };
}

function searchResults(results: any[]): ToolHandler {
  return (name) => {
    if (name === 'mempalace_status') return toolResult({ status: 'ok', palace: 'test' });
    if (name === 'mempalace_search') return toolResult({ results });
    return toolResult({ success: true });
  };
}

function findToolCall(requests: RecordedRequest[], name: string): any | undefined {
  for (const r of requests) {
    try {
      const payload = JSON.parse(r.body);
      if (payload.method === 'tools/call' && payload.params?.name === name) {
        return payload.params.arguments;
      }
    } catch {
      // Not a JSON-RPC body (e.g. the notification has no id but is JSON).
    }
  }
  return undefined;
}

describe('MemPalaceContextProvider (prototype)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of ['MEMPALACE_ENDPOINT', 'MEMPALACE_API_KEY', 'MEMPALACE_MCP_HTTP_TOKEN']) {
    savedEnv[key] = process.env[key];
  }

  beforeEach(() => {
    for (const key of Object.keys(savedEnv)) delete process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
  });

  it('slugifies wings per user and context, persona/agent scoped', () => {
    expect(
      mempalaceWingForScope({ userId: 'Alice Smith', personaId: 'Secretary', origin: 'client' })
    ).toBe('eluvix-alice-smith-secretary');
    expect(
      mempalaceWingForScope({ userId: 'alice', agentId: 'Fitdjinn', personaId: 'Secretary', origin: 'client' })
    ).toBe('eluvix-alice-fitdjinn');
    expect(mempalaceWingForScope({ userId: 'alice', origin: 'client' })).toBe(
      'eluvix-alice-shared'
    );
    expect(mempalaceWingForScope({ userId: '', origin: 'client' })).toBe(
      'eluvix-default-shared'
    );
  });

  it('explicit wing override is a deliberately shared wing', () => {
    expect(
      mempalaceWingForScope(
        { userId: 'alice', origin: 'client' },
        { mempalace: { wing: 'Shared Team' } }
      )
    ).toBe('shared-team');
  });

  it('rooms derive from the session id, defaulting to general', () => {
    expect(
      mempalaceRoomForScope({ userId: 'alice', sessionId: 'sess-ABC_123', origin: 'client' })
    ).toBe('sess-abc-123');
    expect(mempalaceRoomForScope({ userId: 'alice', origin: 'client' })).toBe('general');
    expect(
      mempalaceRoomForScope(
        { userId: 'alice', sessionId: 'x', origin: 'client' },
        { mempalace: { room: 'Daily Notes' } }
      )
    ).toBe('daily-notes');
  });

  it('resolves the endpoint: config, then env, then default; bare host gains /mcp', () => {
    expect(resolveMemPalaceEndpoint({})).toBe('http://127.0.0.1:8765/mcp');
    expect(resolveMemPalaceEndpoint({ endpoint: 'http://127.0.0.1:8765' })).toBe(
      'http://127.0.0.1:8765/mcp'
    );
    expect(
      resolveMemPalaceEndpoint({ endpoint: 'http://127.0.0.1:9000/mcp/' })
    ).toBe('http://127.0.0.1:9000/mcp');
    process.env.MEMPALACE_ENDPOINT = 'http://127.0.0.1:8777/mcp';
    expect(resolveMemPalaceEndpoint({})).toBe('http://127.0.0.1:8777/mcp');
    expect(resolveMemPalaceEndpoint({ endpoint: 'http://127.0.0.1:8765/mcp' })).toBe(
      'http://127.0.0.1:8765/mcp'
    );
  });

  it('refuses a remote plaintext endpoint at construction; https and loopback are ok', () => {
    expect(
      () => new MemPalaceContextProvider({ endpoint: 'http://example.com:8765/mcp' })
    ).toThrow(/must use https/);
    expect(
      () => new MemPalaceContextProvider({ endpoint: 'https://example.com:8765/mcp' })
    ).not.toThrow();
    expect(
      () => new MemPalaceContextProvider({ endpoint: 'http://127.0.0.1:8765/mcp' })
    ).not.toThrow();
  });

  it('health() calls mempalace_status and sends the session id after initialize', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hub = await startStubHub(searchResults([]));
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      expect(await provider.health()).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      const initReq = hub.requests.find((r) => {
        try {
          return JSON.parse(r.body).method === 'initialize';
        } catch {
          return false;
        }
      });
      expect(initReq).toBeDefined();
      expect(JSON.parse(initReq!.body).params.protocolVersion).toBe('2025-06-18');
      const statusReq = hub.requests.find((r) => {
        try {
          const p = JSON.parse(r.body);
          return p.method === 'tools/call' && p.params?.name === 'mempalace_status';
        } catch {
          return false;
        }
      });
      expect(statusReq).toBeDefined();
      expect(statusReq!.headers['mcp-session-id']).toBe('test-session-1');
    } finally {
      await hub.close();
    }
  });

  it('health() fails clearly when the hub is down, and logs the guidance once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = new MemPalaceContextProvider({
      endpoint: 'http://127.0.0.1:59992/mcp'
    });
    expect(await provider.health()).toBe(false);
    expect(await provider.health()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mempalace serve'));
  });

  it('recall() searches the user wing and maps results to blocks', async () => {
    const hub = await startStubHub(
      searchResults([
        {
          text: 'Prefers dark mode and short replies.',
          wing: 'eluvix-alice-shared',
          room: 'general',
          source_file: 'eluvix:alice',
          similarity: 0.88
        },
        {
          text: 'Lives in Chicago.',
          wing: 'eluvix-alice-shared',
          room: 'general',
          source_file: 'eluvix:alice',
          similarity: 0.71
        }
      ])
    );
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      const result = await provider.recall(
        'preferences',
        { userId: 'alice', origin: 'client' },
        800
      );
      expect(result.provider).toBe('mempalace');
      expect(result.blocks).toHaveLength(2);
      expect(result.blocks[0].text).toBe('Prefers dark mode and short replies.');
      expect(result.blocks[0].score).toBe(0.88);
      expect(result.blocks[0].uri).toBe('mempalace://eluvix-alice-shared/general');
      expect(result.tokenEstimate).toBeGreaterThan(0);

      const args = findToolCall(hub.requests, 'mempalace_search');
      expect(args).toBeDefined();
      expect(args.query).toBe('preferences');
      expect(args.wing).toBe('eluvix-alice-shared');
      expect(args.limit).toBe(8);
    } finally {
      await hub.close();
    }
  });

  it('recall() works when the hub answers tools/call as SSE', async () => {
    const hub = await startStubHub(
      searchResults([
        {
          text: 'SSE-delivered memory.',
          wing: 'eluvix-alice-shared',
          room: 'general',
          similarity: 0.9
        }
      ]),
      { sse: true }
    );
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      const result = await provider.recall(
        'memory',
        { userId: 'alice', origin: 'client' },
        800
      );
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0].text).toBe('SSE-delivered memory.');
    } finally {
      await hub.close();
    }
  });

  it('recall() drops foreign-wing results and keeps unattributed ones', async () => {
    const hub = await startStubHub(
      searchResults([
        { text: 'Bob secret, must not leak to Alice.', wing: 'eluvix-bob-shared', similarity: 0.99 },
        { text: 'No wing field on this result.', similarity: 0.5 }
      ])
    );
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      const result = await provider.recall(
        'secret',
        { userId: 'alice', origin: 'client' },
        800
      );
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0].text).toBe('No wing field on this result.');
    } finally {
      await hub.close();
    }
  });

  it('recall() returns empty blocks on an empty query without fetching', async () => {
    const hub = await startStubHub(searchResults([{ text: 'unused', wing: 'eluvix-alice-shared' }]));
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      const result = await provider.recall(
        '   ',
        { userId: 'alice', origin: 'client' },
        800
      );
      expect(result.blocks).toEqual([]);
      expect(hub.requests).toHaveLength(0);
    } finally {
      await hub.close();
    }
  });

  it('recall() throws on a hub error (fail-fast, like mem0)', async () => {
    const hub = await startStubHub(() => ({
      httpStatus: 500,
      body: { error: 'boom' }
    }));
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      await expect(
        provider.recall('vault', { userId: 'alice', origin: 'client' }, 800)
      ).rejects.toThrow(/HTTP 500/);
    } finally {
      await hub.close();
    }
  });

  it('recall() respects the token budget, slicing the first block when needed', async () => {
    const longText = 'x'.repeat(400);
    const hub = await startStubHub(
      searchResults([{ text: longText, wing: 'eluvix-alice-shared', similarity: 1 }])
    );
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      // 400 chars ~= 100 tokens; budget 64 forces the slice path.
      const result = await provider.recall('x', { userId: 'alice', origin: 'client' }, 64);
      expect(result.blocks).toHaveLength(1);
      expect(result.blocks[0].text.length).toBe(64 * 4);
      expect(result.tokenEstimate).toBeLessThanOrEqual(64);
    } finally {
      await hub.close();
    }
  });

  it('remember() files the verbatim turn as a drawer in the user wing/room', async () => {
    const seen: any[] = [];
    const hub = await startStubHub((name, args) => {
      if (name === 'mempalace_status') return toolResult({ status: 'ok' });
      if (name === 'mempalace_add_drawer') {
        seen.push(args);
        return toolResult({ success: true, drawer_id: 'drawer_abc', wing: args.wing, room: args.room });
      }
      return toolResult({ results: [] });
    });
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      await provider.remember(
        {
          user: { role: 'user', content: 'add two pieces of pizza to my diet' },
          assistant: 'Logged two pieces of pizza.'
        },
        { userId: 'alice', sessionId: 'sess-1', origin: 'client' }
      );
      expect(seen).toHaveLength(1);
      expect(seen[0].wing).toBe('eluvix-alice-shared');
      expect(seen[0].room).toBe('sess-1');
      expect(seen[0].content).toBe(
        'User: add two pieces of pizza to my diet\nAssistant: Logged two pieces of pizza.'
      );
      expect(seen[0].source_file).toBe('eluvix:alice');
      expect(seen[0].added_by).toBe('eluvix');
    } finally {
      await hub.close();
    }
  });

  it('remember() fails open with a warning when the hub rejects the write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hub = await startStubHub((name) => {
      if (name === 'mempalace_add_drawer') {
        return { httpStatus: 500, body: { error: 'boom' } };
      }
      return toolResult({ status: 'ok', results: [] });
    });
    try {
      const provider = new MemPalaceContextProvider({ endpoint: hub.url });
      await expect(
        provider.remember(
          {
            user: { role: 'user', content: 'store this' },
            assistant: 'stored'
          },
          { userId: 'alice', origin: 'client' }
        )
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('remember failed'));
    } finally {
      await hub.close();
    }
  });

  it('sends the bearer token from config, then from env', async () => {
    const hub = await startStubHub(searchResults([]));
    try {
      const withoutToken = new MemPalaceContextProvider({ endpoint: hub.url });
      expect(await withoutToken.health()).toBe(true);
      expect(hub.requests[0].headers['authorization']).toBeUndefined();

      const withConfigToken = new MemPalaceContextProvider({
        endpoint: hub.url,
        apiKey: 'tok-from-config'
      });
      expect(await withConfigToken.health()).toBe(true);
      const configReq = hub.requests.find(
        (r) => r.headers['authorization'] === 'Bearer tok-from-config'
      );
      expect(configReq).toBeDefined();

      process.env.MEMPALACE_MCP_HTTP_TOKEN = 'tok-from-env';
      const withEnvToken = new MemPalaceContextProvider({ endpoint: hub.url });
      expect(await withEnvToken.health()).toBe(true);
      const envReq = hub.requests.find(
        (r) => r.headers['authorization'] === 'Bearer tok-from-env'
      );
      expect(envReq).toBeDefined();
    } finally {
      await hub.close();
    }
  });

  it('createContextProvider wires the mempalace provider', () => {
    const provider = createContextProvider({
      enabled: true,
      provider: 'mempalace',
      endpoint: 'http://127.0.0.1:8765/mcp'
    });
    expect(provider.id).toBe('mempalace');
    expect(provider).toBeInstanceOf(MemPalaceContextProvider);
  });
});
