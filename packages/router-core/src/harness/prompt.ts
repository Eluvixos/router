import type { ChatMessage } from '../index.js';

/** Extract the plain text of a single chat message (string or text parts). */
export function messageText(msg: ChatMessage | undefined): string {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter(p => p.type === 'text')
      .map(p => (p as { type: 'text'; text: string }).text)
      .join('\n');
  }
  return '';
}

/**
 * Audit M-11: strip forged system-role markers from non-system text.
 * The flat text prompts built here (and in discovery.ts buildCliPrompt)
 * mark the genuine system turn with `[SYSTEM]:` / `System:`, so the same
 * marker at the start of a line in user, assistant, or tool text lets
 * untrusted content impersonate a system instruction to a text-prompt
 * harness. Only line-leading markers are rewritten — the rest of the
 * line is preserved verbatim — and genuine system turns are never passed
 * through this function. The guard pattern `fake_system_token_injection`
 * (guard.ts) is the second layer: it flags the same marker in content
 * that reaches the prompt guard before this strip runs.
 */
export function stripFakeSystemRoleMarkers(text: string): string {
  if (!text) return text;
  return text
    .split('\n')
    .map(line =>
      line.replace(
        /^([ \t]*)(?:\[\s*system\s*\]\s*:|system\s*:)/i,
        '$1[role-marker removed]:'
      )
    )
    .join('\n');
}

/**
 * Build the single text prompt handed to a harness agent.
 *
 * System messages (which carry the injected <eluvix-memory> block) are always
 * included, on every turn — previously only the last user message was sent,
 * so recalled memories, the system prompt, history, and tools never reached
 * opencode/ACP agents at all.
 *
 * When `includeHistory` is true (stateless/per-request mode, a freshly
 * created server-side session, or an inherently per-request transport like
 * ACP), the prior conversation turns are folded in as a labeled transcript
 * so the agent sees the full conversation. When false (a persistent
 * server-side session that already holds the earlier turns), only the system
 * context plus the latest user message are sent.
 *
 * Audit M-11: non-system turns are passed through
 * stripFakeSystemRoleMarkers so user/assistant/tool text cannot forge a
 * `[SYSTEM]:` turn in the flat transcript.
 */
export function buildHarnessPrompt(
  messages: ChatMessage[],
  options: { includeHistory: boolean }
): string {
  const list = Array.isArray(messages) ? messages : [];
  const systemParts = list
    .filter(m => m.role === 'system')
    .map(m => messageText(m))
    .filter(t => t.trim().length > 0);
  const convo = list.filter(m => m.role !== 'system');

  const sections: string[] = [];
  if (systemParts.length > 0) {
    sections.push(systemParts.join('\n\n'));
  }

  if (options.includeHistory) {
    if (convo.length > 0) {
      const transcript = convo
        .map(m => {
          const label =
            m.role === 'user'
              ? 'User'
              : m.role === 'assistant'
              ? 'Assistant'
              : m.role === 'tool'
              ? 'Tool'
              : m.role;
          return `${label}: ${stripFakeSystemRoleMarkers(messageText(m))}`;
        })
        .join('\n\n');
      sections.push(transcript);
    }
  } else {
    const lastUser = [...convo].reverse().find(m => m.role === 'user') || convo[convo.length - 1];
    const text = stripFakeSystemRoleMarkers(messageText(lastUser));
    if (text) sections.push(text);
  }

  return sections.join('\n\n');
}

/**
 * Decide whether a failed harness turn failed because the cached server-side
 * session no longer exists (server restart, session expiry). A 404/410 on a
 * session-scoped request is the canonical signal; for other error statuses
 * the body is peeked at (via a clone, leaving the original response intact)
 * for an explicit session-not-found message.
 */
export async function isSessionGoneResponse(res: Response): Promise<boolean> {
  if (res.status === 404 || res.status === 410) return true;
  if (res.status >= 400) {
    try {
      const text = await res.clone().text();
      return /session[^a-z0-9]{0,4}(not found|does not exist|expired|unknown)|unknown session|no such session/i.test(
        text
      );
    } catch {
      return false;
    }
  }
  return false;
}
