import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { inspectHarnessObservation } from './deep-guard.js';
import { buildHarnessPrompt } from './prompt.js';
import { fetchWithSafeRedirects, readCappedJson } from '../fetch-policy.js';
import { resolveUpstreamSecret } from '../secrets.js';

export async function forwardA2aHarness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  timeoutMs = 60000,
  clientSignal?: AbortSignal,
  scope?: RequestScope,
  hops = 0
): Promise<Response> {
  const base = upstream.endpoint.trim().replace(/\/+$/, '');
  const agentId = upstream.harness?.agentId || 'default';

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
    () => controller.abort(new DOMException(`A2A harness timed out after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs
  );
  if (clientSignal) {
    if (clientSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Client aborted request', 'AbortError');
    }
    clientSignal.addEventListener('abort', () => controller.abort(clientSignal.reason), { once: true });
  }

  // Audit M-10: mid-loop guard on the outbound prompt, following the
  // opencode/cline pattern — a blocked prompt never reaches the agent,
  // and a stripped/sanitized prompt is what gets sent.
  let promptText = buildHarnessPrompt(request.messages, { includeHistory: true });
  const promptCheck = inspectHarnessObservation(promptText, 'a2a_prompt', upstream.harness?.midLoopGuard);
  if (!promptCheck.allowed) {
    return new Response(
      JSON.stringify({
        error: {
          message: promptCheck.blockedReason || 'Blocked by Eluvix A2A mid-loop PromptGuard',
          type: 'harness_mid_loop_guard_blocked',
          code: 'prompt_injection_detected'
        }
      }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-harness': 'a2a',
          'x-eluvix-guard-injections': '1'
        }
      }
    );
  }
  promptText = promptCheck.sanitizedText;
  const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const sessionId = scope?.sessionId || `sess-${scope?.userId || 'default'}`;

  try {
    const rpcPayload = {
      jsonrpc: '2.0',
      id: taskId,
      method: 'tasks/send',
      params: {
        id: taskId,
        sessionId,
        agentId,
        message: {
          role: 'user',
          parts: [{ type: 'text', text: promptText }]
        }
      }
    };

    const res = await fetchWithSafeRedirects(base, {
      method: 'POST',
      headers,
      body: JSON.stringify(rpcPayload),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return new Response(
        JSON.stringify({
          error: {
            message: `A2A harness error (${res.status}): ${errText}`,
            type: 'harness_error'
          }
        }),
        { status: res.status, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const rpcRes: any = await readCappedJson(res);
    const taskResult = rpcRes?.result || rpcRes;

    const parts: string[] = [];
    // Extract from status.message.parts or artifacts
    const statusParts = taskResult?.status?.message?.parts;
    if (Array.isArray(statusParts)) {
      for (const p of statusParts) {
        if (typeof p.text === 'string' && p.text.trim()) parts.push(p.text.trim());
      }
    }
    if (Array.isArray(taskResult?.artifacts)) {
      for (const art of taskResult.artifacts) {
        if (Array.isArray(art.parts)) {
          for (const p of art.parts) {
            if (typeof p.text === 'string' && p.text.trim()) parts.push(p.text.trim());
          }
        }
      }
    }
    if (parts.length === 0 && typeof taskResult?.output === 'string') {
      parts.push(taskResult.output);
    }

    // Audit M-10: mid-loop guard on the remote agent's reply (status
    // message parts + artifacts) before it is returned as the completion
    // text — the reply is untrusted agent output re-ingested into the
    // caller's context.
    const rawContent = parts.join('\n\n');
    const contentCheck = inspectHarnessObservation(
      rawContent,
      'a2a_agent_response',
      upstream.harness?.midLoopGuard
    );
    if (!contentCheck.allowed) {
      return new Response(
        JSON.stringify({
          error: {
            message: contentCheck.blockedReason || 'A2A response blocked by mid-loop PromptGuard',
            type: 'prompt_guard_violation',
            code: 'mid_loop_injection_blocked'
          }
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'x-eluvix-harness': 'a2a',
            'x-eluvix-guard-injections': '1'
          }
        }
      );
    }
    const content = contentCheck.sanitizedText;
    const modelId = request.model && request.model !== 'auto' ? request.model : `a2a/${agentId}`;
    const completionId = `chatcmpl-a2a-${Date.now()}`;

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
          'x-eluvix-harness': 'a2a'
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
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-model': modelId,
          'x-eluvix-harness': 'a2a'
        }
      }
    );
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}
