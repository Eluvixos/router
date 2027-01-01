import type { ChatMessage } from '../index.js';

export interface RequestScope {
  userId: string;
  sessionId?: string;
  agentId?: string;
  /**
   * Credential-derived role (admin/operator/readonly/agent/client),
   * set only by server-side auth code from the proved credential —
   * never from request body/metadata (audit H12). Used as the ZTAgent
   * OPA input role; absent means least-privilege 'client'.
   */
  role?: string;
  /**
   * Credential-scoped containment subject (e.g. API-key id) when it
   * differs from the memory userId, so ZTAgent containment keys to the
   * credential rather than a shared user bucket (audit H12).
   */
  credentialId?: string;
  companyId?: string;
  issueId?: string;
  origin: 'client' | 'harness' | 'playground';
  /**
   * Resolved persona id for this request (personas Phase 1), set only by
   * server-side code after resolvePersona validated it against the
   * credential's scopes — never trusted from request body/metadata alone.
   * Drives the persona memory partition.
   */
  personaId?: string;
  /**
   * True only when server-side auth verified a signed federation
   * assertion (audit H5) and scope.userId is the namespaced
   * `fed:<issuer>:<sub>` identity. Never set from body/metadata.
   * Verified federated users get their own memory partition;
   * unattributed peer traffic still gets none.
   */
  federatedAssertionVerified?: boolean;
  /**
   * Credential scopes (persona:<id> / domain:<name> / *) proved by the
   * caller's key, for persona + memory-domain enforcement in the router.
   */
  scopes?: string[];
  /** Secretary scope manifest id governing this request (Phase 1a). */
  manifestId?: string;
  /** Secretary scope (health/projects/…) of the manifest. */
  secretaryScope?: string;
}

export interface RecallBlock {
  uri?: string;
  text: string;
  score?: number;
  level?: 'L0' | 'L1' | 'L2';
  /**
   * Stored capture time (ISO) when the provider knows it. The secretary
   * assembler enforces manifest retention against this, never against
   * recall time; absent = age unprovable (excluded under a manifest).
   */
  capturedAt?: string;
}

/**
 * Extract a stored capture date from an external provider entry,
 * across the field spellings providers use. Undefined when the
 * provider does not report one (age unprovable under a manifest).
 */
export function recallCapturedAt(entry: any): string | undefined {
  const candidates = [
    entry?.created_at, entry?.createdAt, entry?.updated_at, entry?.updatedAt,
    entry?.timestamp, entry?.date, entry?.valid_at, entry?.validAt,
    entry?.metadata?.created_at, entry?.metadata?.createdAt,
    entry?.metadata?.timestamp, entry?.metadata?.date,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    } else if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      const ms = candidate < 10_000_000_000 ? candidate * 1000 : candidate;
      return new Date(ms).toISOString();
    }
  }
  return undefined;
}

export interface RecallResult {
  blocks: RecallBlock[];
  tokenEstimate: number;
  provider: string;
  latencyMs: number;
}

export type MemoryProviderType =
  | 'builtin'
  | 'openviking'
  | 'mem0'
  | 'graphiti'
  | 'lightrag'
  | 'cognee'
  | 'supermemory'
  | 'claudemem'
  | 'mempalace';

export interface MemoryConfig {
  enabled?: boolean;
  provider?: MemoryProviderType;
  endpoint?: string;
  apiKey?: string;
  recallBudgetTokens?: number;
  recallTimeoutMs?: number;
  writeBack?: boolean;
  autoCommitTurns?: number;
  /**
   * Controls whether recalled memories may be sent to cloud upstreams:
   * - false (default): never allow memory-tainted prompts to hit cloud upstreams unless cloudMode='strip'
   * - true: allow recalled memory blocks to be sent to cloud upstreams
   */
  allowCloudEgress?: boolean;
  /**
   * When allowCloudEgress is false:
   * - 'filter' (default): remove non-local upstreams from consideration when memory is recalled
   * - 'strip': keep non-local upstreams as candidates, but strip the <eluvix-memory> block before sending to them
   */
  cloudMode?: 'filter' | 'strip';
  /**
   * Optional OpenViking-specific settings (e.g. default reading tier L0/L1/L2 or resource roots)
   */
  openviking?: {
    readingLevel?: 'L0' | 'L1' | 'L2';
    scopePrefixes?: string[];
  };
  /**
   * Optional MemPalace-specific settings. `wing` deliberately shares
   * one wing across users/contexts — only set it when that sharing is
   * intended (MemPalace has no per-user RBAC; the default wing is
   * per-user-per-context, see mempalaceWingForScope). `room` overrides
   * the session-derived room.
   */
  mempalace?: {
    wing?: string;
    room?: string;
  };
  /**
   * Retention window in days (audit M-20). When set, the builtin provider's
   * recall excludes items older than this many days. Unset (the default)
   * keeps items forever — the previous behavior. External providers
   * (mem0/openviking) manage their own retention server-side.
   */
  retentionDays?: number;
}

/** True for loopback hostnames (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '[::1]' ||
    /^127\./.test(host)
  );
}

/**
 * Memory-provider endpoint policy (audit H-9/M-18): a provider endpoint
 * receives the user's memory queries and stored turns, so it must be
 * https: — plain http: is allowed only for loopback endpoints (the local
 * default deployment). Enforced at provider construction so a config
 * pointing memory traffic at a remote plaintext endpoint fails fast
 * instead of silently exfiltrating.
 */
export function assertProviderEndpointAllowed(endpoint: string, providerName: string): void {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`${providerName} memory provider endpoint is not a valid URL: ${endpoint}`);
  }
  if (url.username || url.password) {
    throw new Error(`${providerName} memory provider endpoint must not embed credentials`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === '169.254.169.254' || host === '100.100.100.200' || host === 'fd00:ec2::254' ||
    host.startsWith('169.254.') || host.endsWith('.internal') || host === 'metadata.google.internal'
  ) {
    throw new Error(`${providerName} memory provider endpoint is a blocked metadata/internal target`);
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return;
  throw new Error(
    `${providerName} memory provider endpoint must use https: (plain http: is only allowed for loopback hosts): ${endpoint}`
  );
}

export interface KnowledgeBaseConfig {
  enabled?: boolean;
  backend?: 'openviking-resources' | 'lightrag' | 'local-fts';
  endpoint?: string;
  collectionUri?: string;
  topK?: number;
  maxTokens?: number;
  /**
   * Recall timeout in milliseconds (hunt-3 B-M4). Defaults to 1500 when
   * unset, matching Mem0/OpenViking's `recallTimeoutMs`.
   */
  recallTimeoutMs?: number;
  citationMode?: 'inline-uris' | 'silent';
  /**
   * Controls whether retrieved knowledge may be sent to cloud upstreams:
   * - false (default): never allow knowledge-tainted prompts to hit cloud upstreams unless cloudMode='strip'
   * - true: allow retrieved knowledge blocks to be sent to cloud upstreams
   */
  allowCloudEgress?: boolean;
  /**
   * When allowCloudEgress is false:
   * - 'filter' (default): remove non-local upstreams from consideration when knowledge is retrieved
   * - 'strip': keep non-local upstreams as candidates, but strip the <eluvix-knowledge> block before sending to them
   */
  cloudMode?: 'filter' | 'strip';
}

export interface ContextProvider {
  id: string;
  health(): Promise<boolean>;
  recall(
    query: string,
    scope: RequestScope,
    budgetTokens: number,
    signal?: AbortSignal
  ): Promise<RecallResult>;
  remember(
    turn: { user: ChatMessage; assistant: string },
    scope: RequestScope
  ): Promise<void>;
  commit?(scope: RequestScope): Promise<void>;
}

/**
 * Audit H-9 ownership filter (hunt-3 B-M3), shared by the providers the
 * T5 fix never reached (graphiti, lightrag, cognee, supermemory) and the
 * knowledge backends. Mirrors the mem0/openviking inline filters: never
 * trust the server to have scoped the search to the requesting user.
 * Drop any entry whose owner field names someone else; entries with NO
 * owner field are kept but counted as unattributed — the count is logged,
 * never the content — because these response formats do not guarantee an
 * owner field (the documented H-9 deviation).
 *
 * Owner fields checked: user_id / userId / owner / metadata.user_id,
 * plus the per-provider scoping hints (group_id for graphiti,
 * dataset / dataset_name for cognee).
 */
export function filterOwnedRecallItems<T extends Record<string, any>>(
  items: T[],
  requestingUser: string,
  providerName: string
): T[] {
  let foreignDropped = 0;
  let unattributed = 0;
  const kept = items.filter((entry) => {
    const owner =
      entry?.user_id ??
      entry?.userId ??
      entry?.owner ??
      entry?.group_id ??
      entry?.dataset ??
      entry?.dataset_name ??
      entry?.metadata?.user_id;
    if (owner != null && String(owner) !== '') {
      if (String(owner) !== requestingUser) {
        foreignDropped++;
        return false;
      }
      return true;
    }
    unattributed++;
    // S9: ownerless items are dropped for any named user — keeping them
    // leaked other users' memories when the provider omitted owner fields.
    // The shared 'default' partition keeps legacy behavior.
    return requestingUser === 'default';
  });
  if (foreignDropped > 0 || unattributed > 0) {
    console.log(
      `[${providerName}] recall ownership filter: dropped ${foreignDropped} foreign-owned, ${unattributed} unattributed (no owner field; dropped unless requesting user is 'default') of ${items.length} returned`
    );
  }
  return kept;
}
