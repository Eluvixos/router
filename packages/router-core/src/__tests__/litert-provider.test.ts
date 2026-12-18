import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Eluvix,
  UpstreamConfig,
  detectUpstreamModels,
  detectUpstreamModelDetails,
  getEffectiveCostPer1kTokens,
  isLocalUpstream,
  isVisionCapableUpstream,
} from '../index.js';
import { classifyLocalEngineWorkload } from '../vram-arbiter.js';
import { normalizeReasoningControlsForUpstream } from '../ettc.js';

// Mock DB interactions (same as harness-locality.test.ts)
vi.mock('../db.js', () => ({
  logRequest: vi.fn(),
  getRequestLogs: vi.fn().mockReturnValue([]),
  getRollingSpendUsd: vi.fn().mockReturnValue(0),
}));

const LITERT: UpstreamConfig = {
  id: 'local-litert',
  name: 'LiteRT-LM Engine',
  type: 'litert',
  endpoint: 'http://127.0.0.1:9379',
  priority: 25,
  models: ['gemma-4-e4b', 'qwen4-35b-a3b', '*'],
};

const COMPLETION = JSON.stringify({
  id: 'chatcmpl-litert',
  object: 'chat.completion',
  created: 0,
  model: 'gemma-4-e4b',
  choices: [{ index: 0, message: { role: 'assistant', content: 'on-device hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
});

describe('LiteRT-LM provider (litert-lm serve, :9379)', () => {
  let tmpDir: string;
  let origConfigHome: string | undefined;
  let origDataHome: string | undefined;

  beforeEach(() => {
    origConfigHome = process.env.XDG_CONFIG_HOME;
    origDataHome = process.env.XDG_DATA_HOME;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-litert-core-'));
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origConfigHome;
    if (origDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = origDataHome;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('discovers models from GET /v1/models', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gemma-4-e4b', object: 'model', owned_by: 'litert-lm' },
            { id: 'qwen4-35b-a3b', object: 'model', owned_by: 'litert-lm' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const result = await detectUpstreamModelDetails(structuredClone(LITERT));
    expect(result.models).toEqual(['gemma-4-e4b', 'qwen4-35b-a3b']);
    expect(result.details[0].ownedBy).toBe('litert-lm');
    expect(calls[0]).toBe('http://127.0.0.1:9379/v1/models');
  });

  it('returns an empty catalog when litert-lm serve is down (no invented models)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:9379'));
    await expect(detectUpstreamModels(structuredClone(LITERT), 1000)).resolves.toEqual([]);
  });

  it('returns an empty catalog when the server answers with no models', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await expect(detectUpstreamModels(structuredClone(LITERT), 1000)).resolves.toEqual([]);
  });

  it('forwards chat completions to /v1/chat/completions at $0.00', async () => {
    let capturedUrl = '';
    let capturedBody: any = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(COMPLETION, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const router = new Eluvix({ strategy: 'cost-complexity', upstreams: [structuredClone(LITERT)] });
    const res = await router.routeChatCompletion({
      model: 'gemma-4-e4b',
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe('http://127.0.0.1:9379/v1/chat/completions');
    expect(capturedBody.model).toBe('gemma-4-e4b');
    expect(res.headers.get('x-eluvix-upstream')).toBe('local-litert');
    expect(res.headers.get('x-eluvix-cost-usd')).toBe('0.000000');
    const json = await res.json();
    expect(json.choices[0].message.content).toBe('on-device hello');
  });

  it('streams SSE chat completions through the OpenAI-compatible path', async () => {
    const sse =
      'data: {"id":"chatcmpl-litert","object":"chat.completion.chunk","model":"gemma-4-e4b","choices":[{"index":0,"delta":{"content":"on-"},"finish_reason":null}]}\n\n' +
      'data: {"id":"chatcmpl-litert","object":"chat.completion.chunk","model":"gemma-4-e4b","choices":[{"index":0,"delta":{"content":"device"},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';
    let capturedBody: any = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    const router = new Eluvix({ strategy: 'cost-complexity', upstreams: [structuredClone(LITERT)] });
    const res = await router.routeChatCompletion({
      model: 'gemma-4-e4b',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(res.status).toBe(200);
    expect(capturedBody.stream).toBe(true);
    const text = await res.text();
    expect(text).toContain('on-');
    expect(text).toContain('device');
    expect(text).toContain('[DONE]');
  });

  it('forwards embeddings to /v1/embeddings', async () => {
    let capturedUrl = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: [0.6, 0.8] }],
          model: 'gemma-4-e4b',
          usage: { prompt_tokens: 2, total_tokens: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const router = new Eluvix({ upstreams: [structuredClone(LITERT)] });
    const res = await router.routeEmbeddings({ model: 'gemma-4-e4b', input: 'embed me' });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe('http://127.0.0.1:9379/v1/embeddings');
    expect(res.headers.get('x-eluvix-upstream')).toBe('local-litert');
    const json = await res.json();
    expect(json.data[0].embedding).toHaveLength(2);
  });

  it('is local and zero-cost at the default loopback endpoint', () => {
    expect(isLocalUpstream(structuredClone(LITERT))).toBe(true);
    expect(getEffectiveCostPer1kTokens(structuredClone(LITERT))).toBe(0);
    // Locality follows the endpoint host, like every sibling local engine:
    // a public litert endpoint is not local just because of its type.
    expect(
      isLocalUpstream({ ...structuredClone(LITERT), endpoint: 'https://93.184.216.34:9379' })
    ).toBe(false);
  });

  it('is admitted under egressPolicy local-only (explainRoute) and under allow-egress', () => {
    const cloud: UpstreamConfig = {
      id: 'cloud-pricey',
      name: 'Cloud',
      type: 'openai-compatible',
      endpoint: 'https://93.184.216.34/v1',
      priority: 30,
      models: ['gemma-4-e4b'],
      costPer1kTokens: 0.005,
    };

    const localOnly = new Eluvix({
      strategy: 'cost-complexity',
      egressPolicy: 'local-only',
      upstreams: [structuredClone(LITERT), structuredClone(cloud)],
    });
    const explanation = localOnly.explainRoute({
      model: 'gemma-4-e4b',
      messages: [{ role: 'user', content: 'hello' }],
    });
    const egressStep = explanation.steps.find((s) => s.stage === 'egress-policy');
    expect(egressStep?.removed).toContain('cloud-pricey');
    expect(egressStep?.kept).toContain('local-litert');
    expect(explanation.chosenUpstreamId).toBe('local-litert');
    expect(explanation.rankedUpstreams[0]).toEqual({
      id: 'local-litert',
      name: 'LiteRT-LM Engine',
      type: 'litert',
    });

    // There is no cloud-required egress policy; allow-egress admits local
    // engines too, exactly like lemonade/ollama.
    const allowEgress = new Eluvix({
      strategy: 'cost-complexity',
      egressPolicy: 'allow-egress',
      upstreams: [structuredClone(LITERT)],
    });
    const open = allowEgress.explainRoute({
      model: 'gemma-4-e4b',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(open.chosenUpstreamId).toBe('local-litert');
    expect(open.error).toBeUndefined();
  });

  it('does not wildcard-capture explicit cloud/agent model ids', () => {
    const router = new Eluvix({ upstreams: [structuredClone(LITERT)] });
    expect(router.matchesModel(structuredClone(LITERT), 'gemma-4-e4b')).toBe(true);
    expect(router.matchesModel(structuredClone(LITERT), 'claude-opus-5-5')).toBe(false);
    expect(router.matchesModel(structuredClone(LITERT), 'gemini-4-carbon')).toBe(false);
    expect(router.matchesModel(structuredClone(LITERT), 'harness/multica')).toBe(false);
  });

  it('treats Gemma 4 models as vision-capable for modality routing', () => {
    expect(isVisionCapableUpstream(structuredClone(LITERT))).toBe(true);
    expect(
      isVisionCapableUpstream({ ...structuredClone(LITERT), models: ['qwen4-35b-a3b'] })
    ).toBe(false);
  });

  it('classifies as an LLM workload for the cooperative VRAM arbiter', () => {
    expect(classifyLocalEngineWorkload(structuredClone(LITERT))).toEqual({
      kind: 'llm',
      engineKey: 'litert',
    });
  });

  it('strips non-OpenAI thinking controls like sibling local engines', () => {
    const out = normalizeReasoningControlsForUpstream(
      { model: 'gemma-4-e4b', thinking: { type: 'disabled' }, reasoning_effort: 'none' },
      'litert'
    );
    expect(out).not.toHaveProperty('thinking');
    expect(out).not.toHaveProperty('reasoning_effort');
  });
});
