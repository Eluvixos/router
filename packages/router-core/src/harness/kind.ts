import type { UpstreamConfig } from '../index.js';
import type { HarnessKind } from './types.js';

/**
 * Harness kind resolution, shared by request forwarding
 * (`forwardHarnessRequest`), model discovery (`detectUpstreamModels`),
 * and the response-cache bypass in the router. Kept in its own module
 * with type-only imports so discovery can use it without pulling in
 * every harness adapter (child-process spawners included).
 */

/**
 * True when the upstream is dispatched to a harness adapter: an
 * explicit `type: 'harness'`, or an `acp://` endpoint (the legacy
 * agent-wrapper form the forwarder also treats as a harness).
 */
export function isHarnessUpstream(upstream: UpstreamConfig): boolean {
  return (
    upstream.type === 'harness' ||
    (upstream.endpoint || '').trim().toLowerCase().startsWith('acp://')
  );
}

/**
 * Resolve the harness kind for an upstream. An explicit `harness.kind`
 * always wins. When the harness block (or its kind) is absent — e.g. a
 * hand-edited or API-written config — the kind is inferred from the
 * endpoint scheme instead of blindly defaulting to TrueForge: `acp://`
 * (and `cli://` agent wrappers) route to the ACP stdio forwarder,
 * `cai://` to the CrewsAIdarr driven-run adapter, and HTTP(S)
 * endpoints route to the TrueForge REST forwarder. Forwarding and
 * model discovery both resolve through here so the advertised
 * `harness/<kind>` model always matches the adapter that will run.
 */
export function resolveHarnessKind(upstream: UpstreamConfig): HarnessKind {
  if (upstream.harness?.kind) {
    return upstream.harness.kind;
  }
  const endpoint = (upstream.endpoint || '').trim().toLowerCase();
  if (endpoint.startsWith('acp://') || endpoint.startsWith('cli://')) {
    return 'acp';
  }
  if (endpoint.startsWith('opencode-eluvix://') || endpoint.startsWith('opencode://')) {
    return 'opencode';
  }
  if (endpoint.startsWith('swe-agent://')) {
    return 'swe-agent';
  }
  if (endpoint.startsWith('cline://')) {
    return 'cline';
  }
  if (endpoint.startsWith('plandex://')) {
    return 'plandex';
  }
  if (endpoint.startsWith('antigravity-sdk://')) {
    return 'antigravity-sdk';
  }
  if (endpoint.startsWith('harness2://')) {
    return 'harness2';
  }
  if (endpoint.startsWith('cai://')) {
    return 'cai';
  }
  return 'trueforge';
}
