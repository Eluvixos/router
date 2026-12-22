import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { readCappedJson, readCappedText } from '../fetch-policy.js';
import { fetchWithPinnedDnsAndRedirects } from '../pinned-fetch.js';
import { inspectHarnessObservation } from './deep-guard.js';
import { buildHarnessPrompt, messageText } from './prompt.js';
import { resolveUpstreamSecret } from '../secrets.js';

export async function forwardMastraHarness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  timeoutMs = 60000,
  clientSignal?: AbortSignal,
  scope?: RequestScope,
  hops = 0
): Promise<Response> {
  const base = upstream.endpoint.trim().replace(/\/+$/, '');
  const agentId = upstream.harness?.agentId || 'default';
  const action = request.stream ? 'stream' : 'generate';
  const url = `${base}/api/agents/${encodeURIComponent(agentId)}/${action}`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-eluvix-origin': 'harness',
    'x-eluvix-hops': String(hops + 1)
  };
  // M10: resolve SecretRefs (env:/file:/vault:/bao:/keychain:) before
  // sending the key — the raw reference string must never go out as a
  // Bearer token (see trueforge.ts for the full note). An unresolvable
  // reference sends no Authorization header at all.
  const resolvedApiKey = upstream.apiKey
    ? await resolveUpstreamSecret(upstream.apiKey)
    : undefined;
  if (resolvedApiKey) {
    headers['Authorization'] = `Bearer ${resolvedApiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Mastra harness timed out after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs
  );
  if (clientSignal) {
    if (clientSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Client aborted request', 'AbortError');
    }
    clientSignal.addEventListener('abort', () => controller.abort(clientSignal.reason), { once: true });
  }

  // Audit M-10: mid-loop guard on the outbound request, following the
  // opencode/cline pattern. Tool observations are sanitized in place
  // (they are untrusted content re-ingested as context); the flat prompt
  // view is checked as a block gate — Mastra forwards structured
  // messages, so there is no flat prompt to substitute a sanitized
  // version into, and user text is left verbatim unless the guard is
  // configured to block.
  for (const msg of request.messages || []) {
    if (msg.role === 'tool') {
      const check = inspectHarnessObservation(
        messageText(msg),
        'mastra_tool_observation',
        upstream.harness?.midLoopGuard
      );
      if (!check.allowed) {
        clearTimeout(timer);
        return new Response(
          JSON.stringify({
            error: {
              message: check.blockedReason || 'Blocked by Eluvix Mastra mid-loop PromptGuard',
              type: 'harness_mid_loop_guard_blocked',
              code: 'prompt_injection_detected'
            }
          }),
          {
            status: 403,
            headers: {
              'Content-Type': 'application/json',
              'x-eluvix-harness': 'mastra',
              'x-eluvix-guard-injections': '1'
            }
          }
        );
      }
      if (check.sanitizedText !== messageText(msg)) {
        msg.content = check.sanitizedText;
      }
    }
  }
  const promptCheck = inspectHarnessObservation(
    buildHarnessPrompt(request.messages || [], { includeHistory: true }),
    'mastra_prompt',
    upstream.harness?.midLoopGuard
  );
  if (!promptCheck.allowed) {
    clearTimeout(timer);
    return new Response(
      JSON.stringify({
        error: {
          message: promptCheck.blockedReason || 'Blocked by Eluvix Mastra mid-loop PromptGuard',
          type: 'harness_mid_loop_guard_blocked',
          code: 'prompt_injection_detected'
        }
      }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-harness': 'mastra',
          'x-eluvix-guard-injections': '1'
        }
      }
    );
  }

  try {
    const res = await fetchWithPinnedDnsAndRedirects(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        messages: request.messages,
        threadId: scope?.sessionId || `thread-${Date.now()}`,
        resourceId: scope?.userId || 'default'
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      const errText = await readCappedText(res, 65536).catch(() => '');
      return new Response(
        JSON.stringify({
          error: {
            message: `Mastra harness error (${res.status}): ${errText}`,
            type: 'harness_error'
          }
        }),
        { status: res.status, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const modelId = request.model && request.model !== 'auto' ? request.model : `mastra/${agentId}`;
    const completionId = `chatcmpl-mastra-${Date.now()}`;

    const contentType = res.headers.get('content-type') || '';
    if (request.stream && contentType.includes('text/event-stream') && res.body) {
      // Audit M-10: the SSE passthrough used to forward agent output
      // uninspected. Each chunk now goes through the mid-loop guard
      // (same per-chunk handling as trueforge.ts); a blocked chunk
      // errors the stream, a stripped chunk is what is forwarded.
      const sseEncoder = new TextEncoder();
      const sseDecoder = new TextDecoder();
      const inspectSseChunk = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
        if (!text) return;
        const check = inspectHarnessObservation(
          text,
          'mastra_sse_observation',
          upstream.harness?.midLoopGuard
        );
        if (!check.allowed) {
          controller.error(
            new Error(
              check.blockedReason || 'Mastra SSE observation blocked by mid-loop PromptGuard'
            )
          );
          return;
        }
        controller.enqueue(sseEncoder.encode(check.sanitizedText));
      };
      const guardedBody = res.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            inspectSseChunk(sseDecoder.decode(chunk, { stream: true }), controller);
          },
          flush(controller) {
            inspectSseChunk(sseDecoder.decode(), controller);
          }
        })
      );
      return new Response(guardedBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'x-eluvix-model': modelId,
          'x-eluvix-harness': 'mastra'
        }
      });
    }

    const data: any = await readCappedJson(res);
    // Audit M-10: mid-loop guard on the agent's reply before it is
    // returned as the completion text.
    const rawContent = String(
      data?.text ||
        data?.response ||
        data?.content ||
        data?.choices?.[0]?.message?.content ||
        ''
    );
    const contentCheck = inspectHarnessObservation(
      rawContent,
      'mastra_agent_response',
      upstream.harness?.midLoopGuard
    );
    if (!contentCheck.allowed) {
      return new Response(
        JSON.stringify({
          error: {
            message: contentCheck.blockedReason || 'Mastra response blocked by mid-loop PromptGuard',
            type: 'prompt_guard_violation',
            code: 'mid_loop_injection_blocked'
          }
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'x-eluvix-harness': 'mastra',
            'x-eluvix-guard-injections': '1'
          }
        }
      );
    }
    const content = contentCheck.sanitizedText;

    if (request.stream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: modelId,
                choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }]
              })}\n\n`
            )
          );
          ctrl.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: modelId,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
              })}\n\n`
            )
          );
          ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
          ctrl.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'x-eluvix-model': modelId,
          'x-eluvix-harness': 'mastra'
        }
      });
    }

    return new Response(
      JSON.stringify({
        id: completionId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop'
          }
        ],
        usage: data?.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-model': modelId,
          'x-eluvix-harness': 'mastra'
        }
      }
    );
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}
