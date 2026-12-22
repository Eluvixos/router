import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { inspectHarnessObservation } from './deep-guard.js';
import { buildHarnessPrompt } from './prompt.js';
import { readCappedJson, readCappedText } from '../fetch-policy.js';
import { fetchWithPinnedDnsAndRedirects } from '../pinned-fetch.js';
import { resolveUpstreamSecret } from '../secrets.js';

export async function forwardLettaHarness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  timeoutMs = 60000,
  clientSignal?: AbortSignal,
  scope?: RequestScope,
  hops = 0
): Promise<Response> {
  const base = upstream.endpoint.trim().replace(/\/+$/, '');
  const agentId = upstream.harness?.agentId || 'default';
  const url = `${base}/v1/agents/${encodeURIComponent(agentId)}/messages`;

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
    () => controller.abort(new DOMException(`Letta harness timed out after ${timeoutMs}ms`, 'TimeoutError')),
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
  const promptCheck = inspectHarnessObservation(promptText, 'letta_prompt', upstream.harness?.midLoopGuard);
  if (!promptCheck.allowed) {
    return new Response(
      JSON.stringify({
        error: {
          message: promptCheck.blockedReason || 'Blocked by Eluvix Letta mid-loop PromptGuard',
          type: 'harness_mid_loop_guard_blocked',
          code: 'prompt_injection_detected'
        }
      }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-harness': 'letta',
          'x-eluvix-guard-injections': '1'
        }
      }
    );
  }
  promptText = promptCheck.sanitizedText;

  try {
    const res = await fetchWithPinnedDnsAndRedirects(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        messages: [{ role: 'user', content: promptText }],
        user_id: scope?.userId || 'default'
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      const errText = await readCappedText(res, 65536).catch(() => '');
      return new Response(
        JSON.stringify({
          error: {
            message: `Letta harness error (${res.status}): ${errText}`,
            type: 'harness_error'
          }
        }),
        { status: res.status, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const data: any = await readCappedJson(res);
    const rawMessages: any[] = Array.isArray(data?.messages) ? data.messages : [];
    const surfaceTools = (upstream.harness?.approvalPolicy || upstream.harness?.approvals) === 'surface';

    const assistantParts: string[] = [];
    for (const msg of rawMessages) {
      const mType = msg.message_type || msg.role;
      if (mType === 'assistant_message' || mType === 'assistant') {
        if (typeof msg.content === 'string' && msg.content.trim()) {
          assistantParts.push(msg.content.trim());
        } else if (typeof msg.assistant_message === 'string' && msg.assistant_message.trim()) {
          assistantParts.push(msg.assistant_message.trim());
        }
      } else if (surfaceTools && mType === 'function_call') {
        assistantParts.push(`[Tool Call: ${msg.function_call?.name || 'tool'}]`);
      }
    }

    // Audit M-10: mid-loop guard on the agent's reply before it is
    // returned as the completion text — the reply is untrusted agent
    // output re-ingested into the caller's context.
    const rawContent =
      assistantParts.length > 0
        ? assistantParts.join('\n\n')
        : String(data?.content || data?.response || '');
    const contentCheck = inspectHarnessObservation(
      rawContent,
      'letta_agent_response',
      upstream.harness?.midLoopGuard
    );
    if (!contentCheck.allowed) {
      return new Response(
        JSON.stringify({
          error: {
            message: contentCheck.blockedReason || 'Letta response blocked by mid-loop PromptGuard',
            type: 'prompt_guard_violation',
            code: 'mid_loop_injection_blocked'
          }
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'x-eluvix-harness': 'letta',
            'x-eluvix-guard-injections': '1'
          }
        }
      );
    }
    const content = contentCheck.sanitizedText;

    const modelId = request.model && request.model !== 'auto' ? request.model : `letta/${agentId}`;
    const completionId = `chatcmpl-letta-${Date.now()}`;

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
          'x-eluvix-harness': 'letta'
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
          'x-eluvix-harness': 'letta'
        }
      }
    );
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}
