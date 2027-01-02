import { describe, expect, it } from 'vitest';
import {
  ollamaChatToOpenAI,
  ollamaGenerateToOpenAI,
  openAIEmbeddingsToOllama,
  openAIModelsToOllamaTags,
  openAIResponseToOllama,
  sseToOllamaNdjsonStream,
} from '../lib/ollama-compat';
import { isOllamaCompatPath, isProtectedMutationPath } from '../middleware';

async function readAllNdjson(stream: ReadableStream<Uint8Array>): Promise<any[]> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe('ollama-compat translator', () => {
  it('maps chat request options, format, think, tools, and images', () => {
    const out = ollamaChatToOpenAI({
      model: 'auto',
      messages: [{ role: 'user', content: 'describe', images: ['AAAA'] }],
      options: { temperature: 0.2, num_predict: 128, top_k: 40 },
      format: { type: 'object', properties: { ok: { type: 'boolean' } } },
      think: false,
      tools: [{ type: 'function', function: { name: 'ping' } }],
    });
    expect(out.stream).toBe(true);
    expect(out.stream_options).toEqual({ include_usage: true });
    expect(out.max_tokens).toBe(128);
    expect(out.temperature).toBe(0.2);
    expect(out.top_k).toBe(40);
    expect(out.reasoning_effort).toBe('none');
    expect(out.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'ollama_format',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      },
    });
    expect(out.tools).toHaveLength(1);
    expect((out.messages as any[])[0].content).toEqual([
      { type: 'text', text: 'describe' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
  });

  it('maps generate request with system prompt and json format', () => {
    const out = ollamaGenerateToOpenAI({
      model: 'auto',
      system: 'Be brief.',
      prompt: 'hi',
      stream: false,
      format: 'json',
      think: 'low',
    });
    expect(out.stream).toBe(false);
    expect(out.stream_options).toBeUndefined();
    expect(out.reasoning_effort).toBe('low');
    expect(out.response_format).toEqual({ type: 'json_object' });
    expect(out.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'hi' },
    ]);
  });

  it('maps non-stream OpenAI response for chat and generate', () => {
    const sample = {
      model: 'deepseek-v4',
      created: 1700000000,
      choices: [
        {
          finish_reason: 'length',
          message: {
            role: 'assistant',
            content: 'hello',
            reasoning: 'thought',
            tool_calls: [{ function: { name: 'lookup', arguments: '{"id":7}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
    const chat = openAIResponseToOllama(sample, 'chat', 123456);
    expect(chat.done).toBe(true);
    expect(chat.done_reason).toBe('length');
    expect(chat.prompt_eval_count).toBe(10);
    expect(chat.eval_count).toBe(5);
    expect((chat.message as any).thinking).toBe('thought');
    expect((chat.message as any).tool_calls[0].function.arguments).toEqual({ id: 7 });

    const gen = openAIResponseToOllama(sample, 'generate', 123456);
    expect(gen.response).toBe('hello');
    expect(gen.context).toEqual([]);
  });

  it('converts OpenAI SSE stream to Ollama NDJSON with usage and tool calls', async () => {
    const enc = new TextEncoder();
    const sse = [
      'data: {"model":"m1","choices":[{"delta":{"reasoning":"r1"}}]}\n\n',
      'data: {"model":"m1","choices":[{"delta":{"content":"hi "}}]}\n\n',
      'data: {"model":"m1","choices":[{"delta":{"content":"there","tool_calls":[{"index":0,"function":{"name":"fn","arguments":"{\\"a\\":"}}]}}]}\n\n',
      'data: {"model":"m1","choices":[{"finish_reason":"stop","delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}\n\n',
      'data: {"model":"m1","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(sse));
        c.close();
      },
    });
    const events = await readAllNdjson(sseToOllamaNdjsonStream(body, 'chat', process.hrtime.bigint()));
    expect(events[0].done).toBe(false);
    expect(events[0].message.thinking).toBe('r1');
    expect(events[1].message.content).toBe('hi ');
    expect(events[2].message.content).toBe('there');
    const last = events[events.length - 1];
    expect(last.done).toBe(true);
    expect(last.done_reason).toBe('stop');
    expect(last.prompt_eval_count).toBe(12);
    expect(last.eval_count).toBe(4);
    expect(last.message.tool_calls).toEqual([{ function: { name: 'fn', arguments: { a: 1 } } }]);
  });

  it('does not deadlock when initial SSE chunks emit no NDJSON lines (role-only / keepalive / tool_calls)', async () => {
    const enc = new TextEncoder();
    const chunks = [
      ': keep-alive\n\n',
      'data: {"model":"m","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
      'data: {"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"fn","arguments":"{\\"x\\":1}"}}]}}]}\n\n',
      'data: {"model":"m","choices":[{"index":0,"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        let i = 0;
        const pushNext = () => {
          if (i >= chunks.length) {
            c.close();
            return;
          }
          c.enqueue(enc.encode(chunks[i++]));
          setTimeout(pushNext, 5);
        };
        setTimeout(pushNext, 5);
      },
    });
    const events = await readAllNdjson(sseToOllamaNdjsonStream(body, 'chat', process.hrtime.bigint()));
    expect(events).toHaveLength(2);
    expect(events[0].done).toBe(false);
    expect(events[0].message.content).toBe('pong');
    expect(events[1].done).toBe(true);
    expect(events[1].done_reason).toBe('stop');
    expect(events[1].message.tool_calls).toEqual([{ function: { name: 'fn', arguments: { x: 1 } } }]);
  });

  it('maps models and embeddings payloads', () => {
    const tags = openAIModelsToOllamaTags({ data: [{ id: 'auto', created: 1700000000 }] });
    expect(tags.models[0].name).toBe('auto');
    expect(tags.models[0].model).toBe('auto');

    const modern = openAIEmbeddingsToOllama(
      { model: 'emb', data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 3 } },
      false
    );
    expect(modern).toEqual({ model: 'emb', embeddings: [[0.1, 0.2]], prompt_eval_count: 3 });

    const legacy = openAIEmbeddingsToOllama({ data: [{ embedding: [0.3, 0.4] }] }, true);
    expect(legacy).toEqual({ embedding: [0.3, 0.4] });
  });

  it('wires Ollama paths into middleware auth and mutation guards, excluding /api/version', () => {
    for (const p of ['/api/chat', '/api/generate', '/api/tags', '/api/show', '/api/ps', '/api/embed', '/api/embeddings']) {
      expect(isOllamaCompatPath(p)).toBe(true);
    }
    expect(isOllamaCompatPath('/api/version')).toBe(false);
    for (const p of ['/api/chat', '/api/generate', '/api/embed', '/api/embeddings']) {
      expect(isProtectedMutationPath(p)).toBe(true);
    }
  });
});
