import { spawn } from 'node:child_process';
import path from 'node:path';
import type { RequestScope } from '../context/types.js';
import type { ChatRequest, UpstreamConfig } from '../index.js';
import { resolveCliExecutable, ACP_CLI_BINARIES } from '../cli-exec.js';
import { inspectHarnessObservation } from './deep-guard.js';
import { buildHarnessPrompt } from './prompt.js';
import { buildChildEnv } from './env.js';
import { isToolAutoApproved } from './approval.js';
import type { HarnessApprovalPolicy, HarnessMcpServerConfig } from './types.js';
import {
  toHarnessMcpServerConfig,
  resolveVectorCraftAutoApproveTools
} from '../vectorcraft-mcp.js';
import {
  toArtCraftHarnessMcpServers,
  resolveArtCraftAutoApproveTools
} from '../artcraft-mcp.js';

/** Grace period between SIGTERM and SIGKILL when cleaning up an ACP child. */
const ACP_KILL_GRACE_MS = 2000;
/** Only the tail of the child's stderr is retained for diagnostics. */
const ACP_STDERR_TAIL_BYTES = 8192;
/**
 * Bound on retained ACP output (hunt-3 B-L1): `fullText` (the non-stream
 * return value) and any single stdout line (`lineBuf`) are each capped
 * at 1MB. A newline-less stdout stream previously grew `lineBuf`
 * without limit and `fullText` accumulated every text delta without
 * cap — only wall-clock time was bounded. Deltas past the cap are still
 * streamed to the client via onDelta; they are just not retained.
 */
const ACP_MAX_OUTPUT_BYTES = 1024 * 1024;

export async function forwardAcpHarness(
  upstream: UpstreamConfig,
  request: ChatRequest,
  timeoutMs = 60000,
  clientSignal?: AbortSignal,
  _scope?: RequestScope,
  hops = 0
): Promise<Response> {
  const harnessCfg = upstream.harness || { kind: 'acp' as const };
  // Audit M-10: mid-loop guard on the outbound prompt, following the
  // opencode/cline pattern — checked BEFORE the binary is resolved or
  // the agent spawns, so a blocked prompt never reaches the agent, and
  // a stripped/sanitized prompt is what gets sent.
  let promptText = buildHarnessPrompt(request.messages || [], { includeHistory: true });
  const promptCheck = inspectHarnessObservation(promptText, 'acp_prompt', harnessCfg.midLoopGuard);
  if (!promptCheck.allowed) {
    return new Response(
      JSON.stringify({
        error: {
          message: promptCheck.blockedReason || 'Blocked by Eluvix ACP mid-loop PromptGuard',
          type: 'harness_mid_loop_guard_blocked',
          code: 'prompt_injection_detected'
        }
      }),
      {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          'x-eluvix-harness': 'acp',
          'x-eluvix-guard-injections': '1'
        }
      }
    );
  }
  promptText = promptCheck.sanitizedText;
  let cmdArray: string[];
  if (Array.isArray(harnessCfg.command) && harnessCfg.command.length > 0) {
    cmdArray = [...harnessCfg.command, ...(Array.isArray(harnessCfg.args) ? harnessCfg.args : [])];
  } else if (typeof harnessCfg.command === 'string' && harnessCfg.command.trim().length > 0) {
    cmdArray = [harnessCfg.command.trim(), ...(Array.isArray(harnessCfg.args) ? harnessCfg.args : [])];
  } else {
    cmdArray = ['goose', 'acp'];
  }
  const rawBin = cmdArray[0].trim();

  // Resolve through the central executable gate (audit M-1): the old
  // basename-only check let a config value like `/tmp/dropped/goose` pass
  // and execute. The resolver enforces the allowlist on the canonical
  // path — the file must exist, be executable, and not live under a
  // world-writable or config-controlled directory. The spawn below uses
  // the RESOLVED path, never the raw config value.
  //
  // Hunt-2 L-B4: the historical test-env exception (`node` allowed when
  // NODE_ENV=test or VITEST was set) is gone. Those markers leak into
  // deployed processes far too easily, and the gate checks the binary,
  // not its arguments — so a config with `node /any/script.js` executed
  // an arbitrary script. Fake ACP agents in the suite now run only under
  // the explicit opt-in ELUVIX_ALLOW_TEST_AGENTS=1, which the
  // router-core test setup sets and which no production config enables
  // by accident.
  const allowTestAgents = process.env.ELUVIX_ALLOW_TEST_AGENTS === '1';
  const resolvedBin = resolveCliExecutable(rawBin, {
    allowedBasenames: allowTestAgents ? [...ACP_CLI_BINARIES, 'node'] : ACP_CLI_BINARIES
  });
  const baseBin = path.basename(resolvedBin);

  // The ACP session/prompt channel carries text only: forwarding a
  // tool-bearing request would silently drop the tools. Fail the attempt
  // instead so router failover can pick an upstream that supports them.
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    throw new Error(
      'ACP harness does not support client tool calling; refusing to silently drop request tools'
    );
  }

  const approvalPolicy: HarnessApprovalPolicy =
    harnessCfg.approvals || harnessCfg.approvalPolicy || 'auto-deny';
  const sessionMcpServers: HarnessMcpServerConfig[] = Array.isArray(harnessCfg.mcpServers)
    ? [...harnessCfg.mcpServers]
    : [];
  if (upstream.vectorcraft?.enabled && !sessionMcpServers.some(s => s.name === 'vectorcraft')) {
    sessionMcpServers.push(toHarnessMcpServerConfig(upstream.vectorcraft));
  }
  if (upstream.artcraft?.enabled) {
    for (const acSrv of toArtCraftHarnessMcpServers(upstream.artcraft)) {
      if (!sessionMcpServers.some(s => s.name === acSrv.name)) {
        sessionMcpServers.push(acSrv);
      }
    }
  }
  const effectiveAutoApproveTools: string[] = [
    ...(Array.isArray(harnessCfg.autoApproveTools) ? harnessCfg.autoApproveTools : []),
    ...(upstream.vectorcraft?.enabled ? resolveVectorCraftAutoApproveTools(upstream.vectorcraft) : []),
    ...(upstream.artcraft?.enabled ? resolveArtCraftAutoApproveTools(upstream.artcraft) : [])
  ];
  // ACP sessions are spawned per request, so the full conversation —
  // system context (incl. the injected <eluvix-memory> block) plus the
  // history transcript — is folded into the prompt. (The prompt was
  // already inspected by the M-10 mid-loop guard above, before the
  // binary was resolved; `promptText` here is the sanitized prompt.)
  const cwd = harnessCfg.cwd || process.cwd();
  const servedModel = `acp/${baseBin}`;
  const completionId = `chatcmpl-acp-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  const runAcpSession = (onDelta: (text: string) => void): Promise<string> => {
    return new Promise((resolve, reject) => {
      const child = spawn(resolvedBin, cmdArray.slice(1), {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Spawn-boundary env scrub (audit H-1 / D3): the agent never
        // inherits the router's own credentials — see harness/env.ts.
        env: buildChildEnv({
          ELUVIX_ORIGIN: 'harness',
          ELUVIX_HOPS: String(hops + 1)
        })
      });

      let fullText = '';
      let lineBuf = '';
      let settled = false;
      let childExited = false;
      let stderrTail = '';
      let killTimer: NodeJS.Timeout | null = null;
      let sessionId = 'acp-session-1';

      const cleanup = () => {
        clearTimeout(timer);
        if (childExited) return;
        try {
          if (!child.killed) {
            child.kill('SIGTERM');
            // Escalate if the agent ignores SIGTERM, otherwise a wedged
            // child outlives the request that spawned it.
            killTimer = setTimeout(() => {
              try {
                if (!childExited) child.kill('SIGKILL');
              } catch {}
            }, ACP_KILL_GRACE_MS);
            killTimer.unref?.();
          }
        } catch {}
      };

      const finishOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(fullText);
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        finishErr(new DOMException(`ACP agent timed out after ${timeoutMs}ms`, 'TimeoutError'));
      }, timeoutMs);

      if (clientSignal) {
        if (clientSignal.aborted) {
          finishErr(new DOMException('Client aborted request', 'AbortError'));
          return;
        }
        clientSignal.addEventListener(
          'abort',
          () => finishErr(new DOMException('Client aborted request', 'AbortError')),
          { once: true }
        );
      }

      const sendRpc = (msg: Record<string, any>) => {
        try {
          if (child.stdin.writable) {
            child.stdin.write(JSON.stringify(msg) + '\n');
          }
        } catch {
          // Agent died mid-write; the close/error handlers settle the turn.
        }
      };

      // Writing to a dead agent's stdin raises EPIPE asynchronously; without
      // a listener that becomes an unhandled error that crashes the router.
      child.stdin.on('error', () => {});
      // stderr is piped, so it MUST be drained: an agent that logs more than
      // the OS pipe buffer (~64KB) blocks mid-turn and the request times
      // out. Consume it, retaining only a bounded rolling tail.
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-ACP_STDERR_TAIL_BYTES);
      });
      child.stderr.on('error', () => {});

      child.on('error', err => finishErr(err));
      child.on('close', code => {
        childExited = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (!settled) {
          // Hunt-3 B-L1: a crash after partial output is NOT a
          // successful turn. The old `fullText.length > 0 || code === 0`
          // returned 200 / [DONE] for a partial answer, which the memory
          // tee's M-21 gate then stored as a completed turn. Only a
          // clean exit counts as success here (a turn that already
          // settled via its id=3 response is unaffected).
          if (code === 0) {
            finishOk();
          } else {
            const tail = stderrTail.trim();
            finishErr(
              new Error(
                `ACP process '${baseBin}' exited with code ${code}${tail ? `: ${tail.slice(-500)}` : ''}`
              )
            );
          }
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        lineBuf += chunk.toString('utf8');
        if (lineBuf.length > ACP_MAX_OUTPUT_BYTES) {
          // Hunt-3 B-L1: a newline-less stdout stream must not grow
          // the line buffer without bound — drop the oversized partial
          // line and keep reading later lines.
          lineBuf = '';
        }
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }

          // 1. Response to initialize (id=1) -> send session/new (id=2)
          if (msg.id === 1 && msg.result) {
            sendRpc({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd, mcpServers: sessionMcpServers }
            });
            continue;
          }

          // 2. Response to session/new (id=2) -> send session/prompt (id=3)
          if (msg.id === 2 && msg.result) {
            sessionId = String(msg.result.sessionId || sessionId);
            sendRpc({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/prompt',
              params: {
                sessionId,
                prompt: [{ type: 'text', text: promptText }]
              }
            });
            continue;
          }

          // 3. Streaming notification: session/update
          if (msg.method === 'session/update') {
            const update = msg.params?.update || msg.params;
            const chunkText =
              update?.content?.text ??
              update?.delta?.text ??
              update?.text ??
              (typeof update?.delta === 'string' ? update.delta : '');
            if (typeof chunkText === 'string' && chunkText) {
              // Audit M-10: mid-loop guard on every streamed observation
              // chunk, following the opencode pattern — a blocked chunk
              // aborts the turn, a stripped chunk is what is retained
              // and streamed onward.
              const obsCheck = inspectHarnessObservation(chunkText, 'acp_tool_observation', harnessCfg.midLoopGuard);
              if (!obsCheck.allowed) {
                finishErr(
                  new Error(obsCheck.blockedReason || 'ACP observation blocked by mid-loop PromptGuard')
                );
                return;
              }
              const safeChunk = obsCheck.sanitizedText;
              // Hunt-3 B-L1: retain at most 1MB of output. Deltas past
              // the cap are still streamed to the client via onDelta.
              if (fullText.length < ACP_MAX_OUTPUT_BYTES) {
                fullText += safeChunk.slice(0, ACP_MAX_OUTPUT_BYTES - fullText.length);
              }
              onDelta(safeChunk);
            }
            continue;
          }

          // 4. Permission request from agent: session/request_permission
          if (msg.method === 'session/request_permission' && msg.id != null) {
            const title = String(msg.params?.toolCall?.title || msg.params?.title || 'tool');
            const options: any[] = Array.isArray(msg.params?.options) ? msg.params.options : [];
            const allowOpt = options.find((o: any) => /allow|approve/i.test(String(o?.kind || o?.optionId || '')));
            const rejectOpt = options.find((o: any) => /reject|deny/i.test(String(o?.kind || o?.optionId || '')));

            if (approvalPolicy === 'surface') {
              const note = `\n[Approval Required: "${title}"]\n`;
              fullText += note;
              onDelta(note);
            }

            // Auto-approval requires an exact allowlist match (audit
            // M-4): a read-only-looking title is never sufficient — the
            // title is supplied by the agent being approved.
            const toolIdentifiers = [
              msg.params?.toolCall?.name,
              msg.params?.toolCall?.toolName,
              msg.params?.toolCall?.title,
              msg.params?.title
            ].filter((v: any): v is string => typeof v === 'string' && v.length > 0);
            const shouldApprove = isToolAutoApproved(
              approvalPolicy,
              toolIdentifiers,
              effectiveAutoApproveTools
            );
            // Hunt-2 M-B2: answer only with an optionId the server
            // actually offered. The old code fabricated 'allow'/'reject'
            // when no offered option matched — under ACP the response
            // optionId must be one of the offered options, and an
            // invented id is a protocol violation the agent may reject
            // or mishandle. When approval has no allow-like option,
            // deny via an offered reject-like option (the safe
            // direction); when neither direction has an offered option,
            // fail the turn loudly instead of inventing an id.
            const pickOfferedId = (opt: any): string | undefined =>
              typeof opt?.optionId === 'string' && opt.optionId.length > 0
                ? opt.optionId
                : undefined;
            const selectedOptionId = shouldApprove
              ? pickOfferedId(allowOpt) ?? pickOfferedId(rejectOpt)
              : pickOfferedId(rejectOpt);
            if (selectedOptionId === undefined) {
              finishErr(
                new Error(
                  `ACP permission request offers no usable optionId for a ` +
                  `${shouldApprove ? 'approval' : 'denial'} decision ` +
                  `(offered optionIds: ${options.map(o => String(o?.optionId ?? '')).join(', ') || 'none'}); ` +
                  `refusing to invent an optionId`
                )
              );
              return;
            }

            sendRpc({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                outcome: {
                  outcome: 'selected',
                  optionId: selectedOptionId
                }
              }
            });
            continue;
          }

          // 5. Final response to session/prompt (id=3)
          if (msg.id === 3) {
            if (msg.error) {
              finishErr(new Error(msg.error.message || 'ACP session/prompt error'));
              return;
            }
            if (typeof msg.result?.text === 'string' && msg.result.text && !fullText) {
              // Audit M-10: same mid-loop guard as the streamed chunks.
              const finalCheck = inspectHarnessObservation(
                msg.result.text,
                'acp_tool_observation',
                harnessCfg.midLoopGuard
              );
              if (!finalCheck.allowed) {
                finishErr(
                  new Error(finalCheck.blockedReason || 'ACP observation blocked by mid-loop PromptGuard')
                );
                return;
              }
              const safeFinal = finalCheck.sanitizedText;
              fullText += safeFinal.slice(0, ACP_MAX_OUTPUT_BYTES);
              onDelta(safeFinal);
            }
            finishOk();
            return;
          }
        }
      });

      // Kick off ACP handshake
      sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }
        }
      });
    });
  };

  if (!request.stream) {
    const text = await runAcpSession(() => {});
    const promptTokens = Math.ceil(promptText.length / 4);
    const completionTokens = Math.ceil(text.length / 4);
    const payload = {
      id: completionId,
      object: 'chat.completion',
      created,
      model: servedModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop'
        }
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens
      }
    };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'x-eluvix-model': servedModel,
        'x-eluvix-harness': 'acp',
        'x-eluvix-prompt-tokens': String(promptTokens),
        'x-eluvix-completion-tokens': String(completionTokens)
      }
    });
  }

  const encoder = new TextEncoder();
  return new Promise<Response>((resolve, reject) => {
    let resolvedInitial = false;
    let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamClosed = false;

    const outStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamControllerRef = ctrl;
      }
    });

    const ensureInitialResolved = () => {
      if (!resolvedInitial) {
        resolvedInitial = true;
        resolve(
          new Response(outStream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              'x-eluvix-model': servedModel,
              'x-eluvix-harness': 'acp'
            }
          })
        );
        streamControllerRef?.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: servedModel,
              choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
            })}\n\n`
          )
        );
      }
    };

    runAcpSession((delta) => {
      ensureInitialResolved();
      streamControllerRef?.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: servedModel,
            choices: [{ index: 0, delta: { content: delta }, finish_reason: null }]
          })}\n\n`
        )
      );
    })
      .then(() => {
        ensureInitialResolved();
        if (!streamClosed && streamControllerRef) {
          streamClosed = true;
          streamControllerRef.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created,
                model: servedModel,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
              })}\n\n`
            )
          );
          streamControllerRef.enqueue(encoder.encode('data: [DONE]\n\n'));
          streamControllerRef.close();
        }
      })
      .catch((err) => {
        if (!resolvedInitial) {
          resolvedInitial = true;
          reject(err);
        } else if (!streamClosed && streamControllerRef) {
          streamClosed = true;
          streamControllerRef.error(err);
        }
      });
  });
}
