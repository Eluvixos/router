export interface LayoutViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface LayoutMetadata {
  id: string; // slug, e.g. "cost-cascade"
  name: string;
  description?: string;
  category?: 'starter' | 'local' | 'hybrid' | 'cost' | 'privacy' | 'agent' | 'custom' | string;
  tags?: string[];
  isExample?: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  nodeCount: number;
  edgeCount: number;
}

/**
 * Registry of node types the editor renders and the compiler understands
 * (must mirror the `nodeTypes` map in RoutingEditor.tsx). Layout
 * import/save rejects anything else — a crafted layout must not plant an
 * unknown node type whose data later compiles into an upstream (hunt-3
 * C-L12). This lives in types.ts so both the server-side layout store
 * and the browser-side import handler share one list.
 */
export const KNOWN_NODE_TYPES: ReadonlySet<string> = new Set([
  'inputNode',
  'agentNode',
  'switchyardNode',
  'semanticGuardNode',
  'privacyGuardNode',
  'ztAgentNode',
  'secretaryPersonaNode',
  'taskRouterNode',
  'agentGatewayNode',
  'mcpToolNode',
  'modelGatewayNode',
  'observabilityNode',
  'lemonadeNode',
  'litertNode',
  'vllmNode',
  'sglangNode',
  'ollamaNode',
  'llamacppNode',
  'eluvixPeerNode',
  'ramalamaNode',
  'comfyuiNode',
  'audioVoiceNode',
  'antigravityNode',
  'codexNode',
  'claudeCodeNode',
  'billamaNode',
  'openaiNode',
  'claudeNode',
  'memoryNode',
  'harnessNode',
  'sandboxNode',
  'knowledgeBaseNode',
  'paperclipBridgeNode',
  'semanticCacheNode',
  'consensusNode',
  'speculativeCascadeNode',
  'fallbackChainNode',
  'confidentialEnclaveNode',
  'crsNode',
  'vectorcraftNode',
  'artcraftNode',
]);

/** Endpoint schemes a layout node may carry (anything else is not a routable upstream target). */
export const ALLOWED_NODE_ENDPOINT_SCHEMES: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'cli:',
  'acp:',
  'ws:',
  'wss:',
]);

/**
 * Audit M-13: strip `dangerouslySkipPermissions` from imported layout
 * data. The flag would otherwise flow into an Antigravity upstream and
 * make the router spawn `agy --dangerously-skip-permissions` (router-core
 * index.ts) for a permission bypass the layout author never had to
 * confirm. An imported layout must never carry it: the flag is deleted
 * (top-level and nested under `antigravity`) with a warning, and the
 * import proceeds without it. An operator who genuinely wants the flag
 * sets it in their own router config, not in a shared layout file.
 */
export function stripDangerousLayoutFlags(data: unknown): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const d = data as Record<string, unknown>;
  const locations: Array<Record<string, unknown>> = [d];
  const nested = d.antigravity;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    locations.push(nested as Record<string, unknown>);
  }
  for (const obj of locations) {
    if (obj.dangerouslySkipPermissions !== undefined) {
      console.warn(
        '[LayoutImport] Stripped "dangerouslySkipPermissions" from imported layout node data: ' +
          'imported layouts must not request a permission bypass.'
      );
      delete obj.dangerouslySkipPermissions;
    }
  }
}

/**
 * Audit M-8: a string that reaches the Bifrost YAML compiler must not
 * carry line breaks or control characters — those are the YAML injection
 * vector (a newline lets a crafted name/model smuggle in a new key).
 * Returns an error message, or null when the value is acceptable.
 */
function validateYamlSafeString(value: unknown, label: string, maxLength = 512): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    return `node "${label}" must be a string`;
  }
  if (value.length > maxLength) {
    return `node "${label}" is too long (max ${maxLength} characters)`;
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return `node "${label}" must not contain line breaks or control characters`;
  }
  return null;
}

/** Audit M-8: a priority that reaches the YAML compiler must be a real number. */
function validatePriority(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? null : 'node "priority" must be a finite number';
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed !== '' && Number.isFinite(Number(trimmed))
      ? null
      : 'node "priority" must be a finite number';
  }
  return 'node "priority" must be a finite number';
}

/**
 * Hunt-3 C-L12: validate one imported/saved node's `data` contents. The
 * compiler copies `data.cliPath` and `data.endpoint` verbatim into
 * upstreams, so a crafted layout could otherwise plant an arbitrary
 * executable path or endpoint. This is the import-time check; the strict
 * cliPath allowlist (`router.ts` isValidCliPath) and the router-core spawn
 * gate still apply at Apply/deploy time.
 *
 * Audit M-8 extends this to the fields the Bifrost YAML compiler
 * interpolates (name/label, selectedModel, model, priority, switchyard
 * routes): they must be YAML-safe strings / finite numbers. Audit M-13
 * strips `dangerouslySkipPermissions` here (see
 * stripDangerousLayoutFlags) instead of rejecting the layout.
 *
 * Returns an error message, or null when the data is acceptable.
 * Note: this function mutates `data` only to strip the M-13 flag.
 */
export function validateLayoutNodeData(data: unknown): string | null {
  if (data === undefined || data === null) return null;
  if (typeof data !== 'object' || Array.isArray(data)) {
    return 'node "data" must be an object';
  }
  const d = data as Record<string, unknown>;
  // M-13: strip before any other check so the flag never survives import.
  stripDangerousLayoutFlags(d);
  const cliPaths: unknown[] = [d.cliPath, (d.antigravity as any)?.cliPath];
  for (const cliPath of cliPaths) {
    if (cliPath === undefined || cliPath === null) continue;
    if (typeof cliPath !== 'string' || !cliPath.trim()) {
      return 'node "cliPath" must be a non-empty string';
    }
    // No shell metacharacters or whitespace, and the binary must be named
    // `agy` (bare or as an absolute path) — anything else is not an
    // Antigravity executable.
    if (/[;&|`$<>\s]/.test(cliPath) || !(cliPath === 'agy' || /(^|\/)agy$/.test(cliPath))) {
      return `node "cliPath" "${cliPath}" is not an allowed Antigravity executable`;
    }
  }
  const endpoint = d.endpoint;
  if (endpoint !== undefined && endpoint !== null) {
    if (typeof endpoint !== 'string' || !endpoint.trim()) {
      return 'node "endpoint" must be a non-empty string';
    }
    if (endpoint.includes('://')) {
      let scheme = '';
      try {
        scheme = new URL(endpoint).protocol;
      } catch {
        return `node "endpoint" "${endpoint}" is not a valid URL`;
      }
      if (!ALLOWED_NODE_ENDPOINT_SCHEMES.has(scheme)) {
        return `node "endpoint" scheme "${scheme}" is not allowed`;
      }
      // No embedded credentials in the authority (SSRF guard territory,
      // rejected here too so a planted endpoint cannot smuggle them).
      if (/:\/\/[^/]*@/.test(endpoint)) {
        return 'node "endpoint" must not contain embedded credentials';
      }
    }
  }
  // M-8: fields the Bifrost YAML compiler interpolates must be YAML-safe.
  for (const field of ['label', 'name', 'selectedModel', 'model', 'customModel', 'strategy']) {
    const problem = validateYamlSafeString(d[field], field);
    if (problem) return problem;
  }
  const priorityProblem = validatePriority(d.priority);
  if (priorityProblem) return priorityProblem;
  // Switchyard routes carry name/id/costLabel into the same YAML output.
  if (Array.isArray(d.routes)) {
    for (const route of d.routes as unknown[]) {
      if (!route || typeof route !== 'object' || Array.isArray(route)) {
        return 'node "routes" entries must be objects';
      }
      const r = route as Record<string, unknown>;
      for (const field of ['id', 'name', 'costLabel']) {
        const problem = validateYamlSafeString(r[field], `routes.${field}`);
        if (problem) return problem;
      }
    }
  }
  return null;
}

export interface Layout {
  id: string; // slug
  name: string;
  description?: string;
  category?: 'starter' | 'local' | 'hybrid' | 'cost' | 'privacy' | 'agent' | 'custom' | string;
  tags?: string[];
  isExample?: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  viewport?: LayoutViewport;
  nodes: any[];
  edges: any[];
}

export interface LayoutsState {
  lastActiveSlug?: string;
  examplesSeededVersion?: number;
}
