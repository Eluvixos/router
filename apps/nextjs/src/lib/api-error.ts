import { randomUUID } from 'node:crypto';

/**
 * L-9: never return a raw `err.message` to API clients — internal error
 * text can leak filesystem paths, hostnames, and dependency internals.
 * Log the full error server-side under a correlation id and return only a
 * generic client message plus that id, so an operator can find the server
 * log line without the client ever seeing internals.
 *
 * Safe validation messages (e.g. a malformed `hfId` rejected by a
 * validator) are allowlisted at the call site and do NOT go through here.
 */
export function safeApiError(
  err: unknown,
  fallbackMessage: string
): { message: string; correlationId: string } {
  const correlationId = randomUUID();
  console.error(`[API error correlationId=${correlationId}]`, err);
  return { message: fallbackMessage, correlationId };
}
