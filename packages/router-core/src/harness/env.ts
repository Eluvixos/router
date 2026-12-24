/**
 * Environment construction for spawned child processes (ACP agents, the
 * antigravity CLI, model probes).
 *
 * Security audit H-1 / decision D3: agent CLIs are autonomous code steered
 * by untrusted prompt text, so they must never inherit the router's own
 * credentials through the environment. `getOrCreateAuthConfig` (auth.ts)
 * deliberately propagates ADMIN_PASSWORD and NEXTAUTH_SECRET into
 * process.env for in-process consumers — that propagation stays — but at
 * the spawn boundary the environment is scrubbed with a denylist (D3
 * chose a denylist over a strict allowlist so harnesses keep the rest of
 * the operator's environment: PATH, HOME, provider CLI config, etc.).
 *
 * The denylist covers:
 * - ADMIN_PASSWORD / NEXTAUTH_SECRET: the dashboard's master credential
 *   and session-signing secret. A child reading /proc/self/environ could
 *   otherwise take over the admin API and forge sessions offline.
 * - MEM0_API_KEY / OPENVIKING_API_KEY: the memory-provider service keys
 *   (context/mem0.ts, context/openviking.ts read them from process.env).
 *   The router itself talks to those providers; spawned agents have no
 *   business holding the keys.
 */
export const CHILD_ENV_DENYLIST: readonly string[] = [
  'ADMIN_PASSWORD',
  'NEXTAUTH_SECRET',
  'MEM0_API_KEY',
  'OPENVIKING_API_KEY',
  // CLAUDE_MEM_LOCAL_API_TOKEN: the router's own ClaudeMem memory-service
  // credential (context/claudemem.ts reads it from process.env when no
  // apiKey is configured). A spawned agent holding it can call the local
  // ClaudeMem worker as the router.
  'CLAUDE_MEM_LOCAL_API_TOKEN',
  // MULTICA_TOKEN: the caller's Multica PAT (`mul_…`). The multica harness
  // adapter is the ONE spawn site that may carry it, and it injects it by
  // direct assignment onto the env object AFTER buildChildEnv returns —
  // the denylist strips it everywhere else, including from any other
  // harness spawn and from a polluted process.env. The token never lives
  // in process.env: it is resolved per call from the upstream SecretRef
  // and handed to exactly one direct child (the `multica` CLI, whose own
  // documented auth is this variable). The CLI's issue commands spawn no
  // subprocesses, so no grandchild of an Eluvix dispatch can inherit it
  // through the CLI — see harness/multica.ts.
  'MULTICA_TOKEN',
  // ELUVIX_API_KEY: the chat-scoped gateway key a harness dispatch hands
  // its executor/improver so they can call back into Eluvix. The
  // harness2 adapter is the ONE spawn site that may carry it, injected by
  // direct assignment AFTER buildChildEnv returns (same pattern as
  // MULTICA_TOKEN above). The ^ELUVIX_ deny pattern already strips it
  // everywhere; the explicit entry documents the single intended
  // injection point. Upstream Harness² does not scrub this name, so it
  // reaches the agent shell — the key must be chat-scoped/capped/
  // revocable (see harness/harness2.ts).
  'ELUVIX_API_KEY',
  // OPENAI_API_KEY / OPENAI_API_BASE: the scoped gateway key + gateway
  // URL a `cai` (CrewsAIdarr) harness dispatch hands its child so the
  // run's model calls flow back through Eluvix. The cai adapter is the
  // ONE spawn site that may carry them, injected by direct assignment
  // AFTER buildChildEnv returns (same pattern as MULTICA_TOKEN above).
  // The ^OPENAI_ deny pattern already strips both everywhere —
  // including an ambient OPENAI_API_BASE, which must never redirect a
  // driven run away from the configured gateway — and the explicit
  // entries document the single intended injection point. The key
  // must be chat-scoped/capped/revocable with a distinct owner userId
  // (see harness/cai.ts).
  'OPENAI_API_KEY',
  'OPENAI_API_BASE',
  // BAO_TOKEN / VAULT_TOKEN: the router uses them (secrets.ts) to fetch
  // upstream API keys from a Vault/Bao server. A spawned agent holding
  // one can read every SecretRef-stored upstream key (hunt-3 B-M5).
  'BAO_TOKEN',
  'VAULT_TOKEN',
  // PAPERCLIP_ELUVIX_HMAC_SECRET / ELUVIX_PAPERCLIP_HMAC_SECRET: both
  // spellings of the secret that signs x-paperclip-context-sig headers
  // (paperclip-auth.ts). A spawned agent holding one can forge paperclip
  // context signatures — paperclip context drives the memory partition
  // (userId::pc:<companyId>), so a forged companyId reads another
  // tenant's builtin memories (hunt-3 B-M5).
  'PAPERCLIP_ELUVIX_HMAC_SECRET',
  'ELUVIX_PAPERCLIP_HMAC_SECRET',
  // Test-only secrets of the same class (hunt-3 B-M5): never let a test
  // HMAC/upstream secret leak to a spawned agent either.
  'ELUVIX_PC_TEST_HMAC_SECRET',
  'ELUVIX_TEST_UPSTREAM_SECRET'
];

export const SENSITIVE_CREDENTIALS_DENYLIST: readonly string[] = [
  'ELUVIX_ADMIN_PASSWORD',
  'LEGACY_ADMIN_PASSWORD',
  'ELUVIX_DB_PATH',
  'ELUVIX_AUTH_FILE',
  'ELUVIX_LDAP_BIND_PASSWORD'
];

/**
 * Build the environment for a child process: a copy of process.env with
 * every denylisted key removed, overlaid with `extra` (e.g. HOME,
 * ELUVIX_ORIGIN). Extras are applied first and the denylist is enforced
 * last, so a caller can never re-introduce a denied key through `extra`.
 */
const CHILD_ENV_DENY_PATTERNS: readonly RegExp[] = [
  /^ELUVIX_(?!ORIGIN$|HOPS$)/,
  /^(AWS_|GOOGLE_|GCP_|AZURE_|OPENAI_|ANTHROPIC_|GEMINI_)/,
  /(_API_KEY|_ACCESS_KEY|_PRIVATE_KEY|_CLIENT_SECRET)$/,
  /^(NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|PYTHONPATH|PYTHONHOME|BASH_ENV|ENV|GIT_SSH_COMMAND|GIT_ASKPASS|SSH_ASKPASS|RUBYOPT|PERL5OPT)$/,
];
const EXTRA_ENV_DENY = new Set([
  'PATH', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'PYTHONPATH', 'PYTHONHOME', 'BASH_ENV', 'GIT_SSH_COMMAND', 'GIT_ASKPASS',
]);

export function buildChildEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      // S2/M24: extras may set HOME/TMPDIR (clean-home callers) but never
      // loader/PATH/interpreter hijack variables.
      if (EXTRA_ENV_DENY.has(key) || key.startsWith('DYLD_')) continue;
      if ((key === 'HOME' || key === 'TMPDIR') && !value.startsWith('/')) continue;
      env[key] = value;
    }
  }
  for (const key of Object.keys(env)) {
    if (
      CHILD_ENV_DENYLIST.includes(key) ||
      SENSITIVE_CREDENTIALS_DENYLIST.includes(key) ||
      CHILD_ENV_DENY_PATTERNS.some((re) => re.test(key))
    ) {
      // ELUVIX_ORIGIN/ELUVIX_HOPS set via extra survive via the pattern
      // lookahead; every other ELUVIX_* (incl. ELUVIX_API_KEY) is stripped.
      delete env[key];
    }
  }
  return env;
}
