export interface OllamaMessage {
  role: string;
  content?: string | null;
  images?: string[];
  thinking?: string;
  tool_calls?: Array<{
    function: {
      name: string;
      arguments: Record<string, unknown> | string;
    };
  }>;
  tool_name?: string;
}

export interface OllamaOptions {
  temperature?: number;
  top_p?: number;
  top_k?: number;
  seed?: number;
  stop?: string | string[];
  num_predict?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
}

export interface OllamaChatRequest {
  model?: string;
  messages?: OllamaMessage[];
  stream?: boolean;
  format?: 'json' | Record<string, unknown>;
  options?: OllamaOptions;
  tools?: unknown[];
  think?: boolean | 'low' | 'medium' | 'high';
}

export interface OllamaGenerateRequest {
  model?: string;
  prompt?: string;
  system?: string;
  images?: string[];
  stream?: boolean;
  format?: 'json' | Record<string, unknown>;
  options?: OllamaOptions;
  think?: boolean | 'low' | 'medium' | 'high';
}

export function buildInternalJsonRequest(
  sourceReq: Request,
  targetPath: string,
  method: 'GET' | 'POST',
  body?: unknown
): Request {
  const headers = new Headers(sourceReq.headers);
  headers.delete('content-length');
  if (method === 'POST') {
    headers.set('content-type', 'application/json');
  }
  const url = new URL(targetPath, sourceReq.url);
  return new Request(url, {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
}

function mapOptionsAndFormat(
  req: {
    model?: string;
    stream?: boolean;
    format?: 'json' | Record<string, unknown>;
    options?: OllamaOptions;
    tools?: unknown[];
    think?: boolean | 'low' | 'medium' | 'high';
  },
  messages: unknown[]
): Record<string, unknown> {
  const stream = req.stream !== false;
  const out: Record<string, unknown> = {
    model: req.model || 'auto',
    messages,
    stream,
  };
  if (stream) {
    out.stream_options = { include_usage: true };
  }
  const opts = req.options;
  if (opts && typeof opts === 'object') {
    if (opts.temperature !== undefined) out.temperature = opts.temperature;
    if (opts.top_p !== undefined) out.top_p = opts.top_p;
    if (opts.top_k !== undefined) out.top_k = opts.top_k;
    if (opts.seed !== undefined) out.seed = opts.seed;
    if (opts.stop !== undefined) out.stop = opts.stop;
    if (opts.presence_penalty !== undefined) out.presence_penalty = opts.presence_penalty;
    if (opts.frequency_penalty !== undefined) out.frequency_penalty = opts.frequency_penalty;
    if (opts.num_predict !== undefined) out.max_tokens = opts.num_predict;
  }
  if (req.format === 'json') {
    out.response_format = { type: 'json_object' };
  } else if (req.format && typeof req.format === 'object') {
    out.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'ollama_format',
        schema: req.format,
      },
    };
  }
  if (req.think === false) {
    out.reasoning_effort = 'none';
  } else if (req.think === 'low' || req.think === 'medium' || req.think === 'high') {
    out.reasoning_effort = req.think;
  }
  if (Array.isArray(req.tools) && req.tools.length > 0) {
    out.tools = req.tools;
  }
  return out;
}

function mapOllamaMessageToOpenAI(msg: OllamaMessage): Record<string, unknown> {
  if (Array.isArray(msg.images) && msg.images.length > 0) {
    const parts: Array<Record<string, unknown>> = [];
    if (msg.content) {
      parts.push({ type: 'text', text: msg.content });
    }
    for (const b64 of msg.images) {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${b64}` },
      });
    }
    return { role: msg.role || 'user', content: parts };
  }
  const out: Record<string, unknown> = {
    role: msg.role || 'user',
    content: msg.content ?? '',
  };
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    out.tool_calls = msg.tool_calls.map((tc, i) => ({
      id: `call_${i}`,
      type: 'function',
      function: {
        name: tc.function.name,
        arguments:
          typeof tc.function.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {}),
      },
    }));
  }
  return out;
}

export function ollamaChatToOpenAI(req: OllamaChatRequest): Record<string, unknown> {
  const messages = (req.messages || []).map(mapOllamaMessageToOpenAI);
  return mapOptionsAndFormat(req, messages);
}

export function ollamaGenerateToOpenAI(req: OllamaGenerateRequest): Record<string, unknown> {
  const messages: OllamaMessage[] = [];
  if (req.system) {
    messages.push({ role: 'system', content: req.system });
  }
  messages.push({
    role: 'user',
    content: req.prompt ?? '',
    images: req.images,
  });
  return mapOptionsAndFormat(
    {
      model: req.model,
      stream: req.stream,
      format: req.format,
      options: req.options,
      think: req.think,
    },
    messages.map(mapOllamaMessageToOpenAI)
  );
}

export function mapDoneReason(finishReason?: string | null): 'length' | 'stop' {
  return finishReason === 'length' ? 'length' : 'stop';
}

function parseToolCallArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

export function openAIResponseToOllama(
  openaiJson: any,
  mode: 'chat' | 'generate',
  elapsedNs: number,
  fallbackModel = 'auto'
): Record<string, unknown> {
  const choice = openaiJson?.choices?.[0];
  const msg = choice?.message || {};
  const model = openaiJson?.model || fallbackModel;
  const createdAt = openaiJson?.created
    ? new Date(openaiJson.created * 1000).toISOString()
    : new Date().toISOString();
  const content = typeof msg.content === 'string' ? msg.content : '';
  const thinking =
    typeof msg.reasoning === 'string'
      ? msg.reasoning
      : typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : undefined;
  const toolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0
    ? msg.tool_calls.map((tc: any) => ({
        function: {
          name: tc?.function?.name || '',
          arguments: parseToolCallArgs(tc?.function?.arguments),
        },
      }))
    : undefined;
  const usage = openaiJson?.usage || {};
  const base: Record<string, unknown> = {
    model,
    created_at: createdAt,
    done: true,
    done_reason: mapDoneReason(choice?.finish_reason),
    total_duration: elapsedNs,
    prompt_eval_count: usage.prompt_tokens ?? 0,
    eval_count: usage.completion_tokens ?? 0,
  };
  if (mode === 'generate') {
    base.response = content;
    if (thinking !== undefined) base.thinking = thinking;
    base.context = [];
    return base;
  }
  const ollamaMsg: Record<string, unknown> = {
    role: 'assistant',
    content,
  };
  if (thinking !== undefined) ollamaMsg.thinking = thinking;
  if (toolCalls !== undefined) ollamaMsg.tool_calls = toolCalls;
  base.message = ollamaMsg;
  return base;
}

export function openAIModelsToOllamaTags(openaiJson: any): { models: Array<Record<string, unknown>> } {
  const nowIso = new Date().toISOString();
  const list = Array.isArray(openaiJson?.data) ? openaiJson.data : [];
  return {
    models: list.map((m: any) => {
      const id = String(m?.id || m?.name || '');
      return {
        name: id,
        model: id,
        modified_at: m?.created ? new Date(m.created * 1000).toISOString() : nowIso,
        size: 0,
        digest: '',
        details: {
          format: '',
          family: '',
          families: null,
          parameter_size: '',
          quantization_level: '',
        },
      };
    }),
  };
}

export function openAIEmbeddingsToOllama(
  openaiJson: any,
  legacy: boolean,
  fallbackModel = 'auto'
): Record<string, unknown> {
  const items = Array.isArray(openaiJson?.data) ? openaiJson.data : [];
  const embeddings = items.map((d: any) => (Array.isArray(d?.embedding) ? d.embedding : []));
  if (legacy) {
    return { embedding: embeddings[0] ?? [] };
  }
  return {
    model: openaiJson?.model || fallbackModel,
    embeddings,
    prompt_eval_count: openaiJson?.usage?.prompt_tokens ?? 0,
  };
}

export function sseToOllamaNdjsonStream(
  sseBody: ReadableStream<Uint8Array>,
  mode: 'chat' | 'generate',
  startTimeNs: bigint,
  fallbackModel = 'auto'
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let lastModel = fallbackModel;
  let lastFinishReason: string | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let finalized = false;
  let emittedInPull = false;
  const toolCallAcc = new Map<number, { name: string; arguments: string }>();

  const emitLine = (controller: ReadableStreamDefaultController<Uint8Array>, obj: Record<string, unknown>) => {
    emittedInPull = true;
    controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
  };

  const emitFinal = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finalized) return;
    finalized = true;
    const totalDuration = Number(process.hrtime.bigint() - startTimeNs);
    const base: Record<string, unknown> = {
      model: lastModel,
      created_at: new Date().toISOString(),
      done: true,
      done_reason: mapDoneReason(lastFinishReason),
      prompt_eval_count: promptTokens,
      eval_count: completionTokens,
      total_duration: totalDuration,
    };
    if (mode === 'generate') {
      base.response = '';
      base.context = [];
    } else {
      const msg: Record<string, unknown> = { role: 'assistant', content: '' };
      if (toolCallAcc.size > 0) {
        msg.tool_calls = [...toolCallAcc.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, tc]) => ({
            function: {
              name: tc.name,
              arguments: parseToolCallArgs(tc.arguments),
            },
          }));
      }
      base.message = msg;
    }
    emitLine(controller, base);
  };

  const processEventData = (controller: ReadableStreamDefaultController<Uint8Array>, dataStr: string) => {
    const trimmed = dataStr.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      emitFinal(controller);
      return;
    }
    let chunk: any;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (chunk?.model) lastModel = chunk.model;
    if (chunk?.usage) {
      if (typeof chunk.usage.prompt_tokens === 'number') promptTokens = chunk.usage.prompt_tokens;
      if (typeof chunk.usage.completion_tokens === 'number') completionTokens = chunk.usage.completion_tokens;
    }
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) lastFinishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc?.index === 'number' ? tc.index : 0;
        const cur = toolCallAcc.get(idx) || { name: '', arguments: '' };
        if (tc?.function?.name) cur.name += tc.function.name;
        if (tc?.function?.arguments) cur.arguments += tc.function.arguments;
        toolCallAcc.set(idx, cur);
      }
    }
    const content = typeof delta.content === 'string' ? delta.content : '';
    const thinking =
      typeof delta.reasoning === 'string'
        ? delta.reasoning
        : typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : undefined;
    if (content || thinking !== undefined) {
      const nowIso = new Date().toISOString();
      if (mode === 'generate') {
        const line: Record<string, unknown> = {
          model: lastModel,
          created_at: nowIso,
          response: content,
          done: false,
        };
        if (thinking !== undefined) line.thinking = thinking;
        emitLine(controller, line);
      } else {
        const msg: Record<string, unknown> = {
          role: 'assistant',
          content,
        };
        if (thinking !== undefined) msg.thinking = thinking;
        emitLine(controller, {
          model: lastModel,
          created_at: nowIso,
          message: msg,
          done: false,
        });
      }
    }
  };

  const reader = sseBody.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        emittedInPull = false;
        while (!emittedInPull) {
          const { value, done } = await reader.read();
          if (done) {
            if (buffer.trim()) {
              for (const line of buffer.split('\n')) {
                if (line.startsWith('data:')) {
                  processEventData(controller, line.slice(5));
                }
              }
            }
            emitFinal(controller);
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
            if (clean.startsWith('data:')) {
              processEventData(controller, clean.slice(5));
            }
          }
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function extractUpstreamErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `Upstream error (HTTP ${res.status})`;
    const json = JSON.parse(text);
    return json?.error?.message || json?.error || json?.message || text;
  } catch {
    return `Upstream error (HTTP ${res.status})`;
  }
}
