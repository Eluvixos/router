/**
 * Browser-safe ZTAgent Zero-Trust Security types, defaults, and pure signature scanners.
 *
 * CRITICAL INVARIANT: This module MUST contain ZERO `node:*` imports so Next.js
 * client components (Visual Node Routing Editor) and tests can import it safely.
 */

/**
 * Enforcement modes (audit M9 — these were previously indistinguishable):
 * - `observe`: audit only. Never blocks, never records anomalies toward
 *   containment, never contains.
 * - `inline`: blocks the offending request, records anomalies, but never
 *   auto-contains the identity.
 * - `enforced`: blocks and auto-contains (bounded TTL) on critical
 *   signatures or when the 24h anomaly threshold is reached.
 */
export type ZtAgentMode = 'observe' | 'inline' | 'enforced';

export interface ZtAgentOpaConfig {
  enabled: boolean;
  /** OPA Data API decision endpoint (e.g. `http://127.0.0.1:8181/v1/data/ztagent/allow`). */
  url?: string;
  timeoutMs?: number;
  /**
   * Deny when OPA is unreachable / errors / returns a non-2xx. Defaults to
   * TRUE whenever OPA is enabled (audit H9): enabling OPA in the editor
   * must not silently install a fail-open policy check. An operator may
   * explicitly set `false` to accept fail-open behaviour. An undefined /
   * unrecognized OPA decision is always a deny, regardless of this flag.
   */
  failClosed?: boolean;
  /** Optional bearer credential for OPA (literal or SecretRef, e.g. `env:OPA_TOKEN`). */
  apiKey?: string;
}

export interface ZtAgentSidecarConfig {
  enabled: boolean;
  /** ZTAgent Core gateway endpoint (e.g. `http://127.0.0.1:8090`). */
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  /**
   * Best-effort containment sync to the sidecar on contain/unblock
   * (audit H11). The sidecar is NOT a policy decision point in the gate:
   * no documented sidecar decision API exists in this repo, so local
   * containment is authoritative and sync failure never weakens it.
   */
  syncContainment?: boolean;
}

export interface ZtAgentContainmentConfig {
  enabled: boolean;
  /** Auto-contain subject after N blocked/anomalous events inside 24 hours. */
  maxBlocksPer24h: number;
  /** Auto-contain immediately on `contain`-severity destructive command signatures. */
  autoContainOnCritical: boolean;
  /** Optional SOAR / Auth0 / AxonWall webhook invoked after local containment is persisted. */
  webhookUrl?: string;
  /** Optional HMAC-SHA256 secret sent via `x-eluvix-signature` (literal or SecretRef). */
  webhookSecret?: string;
  /**
   * Auto-containment lifetime in hours (audit H9). Bounded 1–168,
   * default 24: automatic containment is never permanent, so a false
   * positive (e.g. quoting a destructive command) self-expires.
   */
  ttlHours?: number;
}

export interface ZtAgentConfig {
  enabled: boolean;
  mode: ZtAgentMode;
  signatureScan?: boolean;
  scanToolOutputs?: boolean;
  containment: ZtAgentContainmentConfig;
  opa?: ZtAgentOpaConfig;
  sidecar?: ZtAgentSidecarConfig;
}

export interface ZtAgentContainedIdentity {
  subject: string;
  reason: string;
  eventId: string;
  triggerType: 'critical-signature' | 'anomaly-threshold' | 'manual' | 'opa-policy' | 'sidecar';
  containedAt: string;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ZtAgentDestructiveMatch {
  ruleId: string;
  label: string;
  severity: 'contain' | 'block';
  excerpt: string;
}

export interface ZtAgentEvaluationResult {
  allowed: boolean;
  mode: ZtAgentMode;
  decision: 'allow' | 'warn' | 'block' | 'contain';
  contained: boolean;
  reason?: string;
  matchedRules: ZtAgentDestructiveMatch[];
  anomaliesLast24h?: number;
  opaAllowed?: boolean;
  eventId?: string;
}

export interface ZtAgentSummary {
  containedCount: number;
  anomaliesLast24h: number;
  containedIdentities: ZtAgentContainedIdentity[];
}

export const DEFAULT_ZTAGENT_CONFIG: ZtAgentConfig = {
  enabled: false,
  mode: 'enforced',
  signatureScan: true,
  scanToolOutputs: true,
  containment: {
    enabled: true,
    maxBlocksPer24h: 3,
    autoContainOnCritical: true,
    ttlHours: 24,
  },
  opa: {
    enabled: false,
    url: 'http://127.0.0.1:8181/v1/data/ztagent/allow',
    timeoutMs: 1500,
    failClosed: true,
  },
  sidecar: {
    enabled: false,
    endpoint: 'http://127.0.0.1:8090',
    timeoutMs: 2000,
    syncContainment: true,
  },
};

export function normalizeZtAgentConfig(raw: unknown): ZtAgentConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const modeRaw = String(r.mode || DEFAULT_ZTAGENT_CONFIG.mode).toLowerCase();
  const mode: ZtAgentMode =
    modeRaw === 'observe' || modeRaw === 'inline' || modeRaw === 'enforced'
      ? modeRaw
      : 'enforced';

  const rawContainment =
    r.containment && typeof r.containment === 'object'
      ? (r.containment as Record<string, unknown>)
      : {};
  const maxBlocksRaw = Number(rawContainment.maxBlocksPer24h);
  const maxBlocksPer24h =
    Number.isFinite(maxBlocksRaw) && maxBlocksRaw >= 1 && maxBlocksRaw <= 1000
      ? Math.floor(maxBlocksRaw)
      : DEFAULT_ZTAGENT_CONFIG.containment.maxBlocksPer24h;

  const rawOpa = r.opa && typeof r.opa === 'object' ? (r.opa as Record<string, unknown>) : {};
  const opaTimeoutRaw = Number(rawOpa.timeoutMs);
  const rawSidecar =
    r.sidecar && typeof r.sidecar === 'object' ? (r.sidecar as Record<string, unknown>) : {};
  const sidecarTimeoutRaw = Number(rawSidecar.timeoutMs);

  return {
    enabled: r.enabled === true,
    mode,
    signatureScan: r.signatureScan !== false,
    scanToolOutputs: r.scanToolOutputs !== false,
    containment: {
      enabled: rawContainment.enabled !== false,
      maxBlocksPer24h,
      autoContainOnCritical: rawContainment.autoContainOnCritical !== false,
      ...(typeof rawContainment.webhookUrl === 'string' && rawContainment.webhookUrl.trim()
        ? { webhookUrl: rawContainment.webhookUrl.trim() }
        : {}),
      ...(typeof rawContainment.webhookSecret === 'string' && rawContainment.webhookSecret.trim()
        ? { webhookSecret: rawContainment.webhookSecret.trim() }
        : {}),
      ttlHours: (() => {
        const ttlRaw = Number(rawContainment.ttlHours);
        return Number.isFinite(ttlRaw) && ttlRaw >= 1 && ttlRaw <= 168
          ? Math.floor(ttlRaw)
          : DEFAULT_ZTAGENT_CONFIG.containment.ttlHours;
      })(),
    },
    opa: {
      enabled: rawOpa.enabled === true,
      url:
        typeof rawOpa.url === 'string' && rawOpa.url.trim()
          ? rawOpa.url.trim()
          : DEFAULT_ZTAGENT_CONFIG.opa!.url,
      timeoutMs:
        Number.isFinite(opaTimeoutRaw) && opaTimeoutRaw >= 100 && opaTimeoutRaw <= 30000
          ? Math.floor(opaTimeoutRaw)
          : DEFAULT_ZTAGENT_CONFIG.opa!.timeoutMs,
      // Fail-closed by default when OPA is enabled (audit H9); only an
      // explicit `false` opts into fail-open.
      failClosed: rawOpa.failClosed !== false,
      ...(typeof rawOpa.apiKey === 'string' && rawOpa.apiKey.trim()
        ? { apiKey: rawOpa.apiKey.trim() }
        : {}),
    },
    sidecar: {
      enabled: rawSidecar.enabled === true,
      endpoint:
        typeof rawSidecar.endpoint === 'string' && rawSidecar.endpoint.trim()
          ? rawSidecar.endpoint.trim().replace(/\/+$/, '')
          : DEFAULT_ZTAGENT_CONFIG.sidecar!.endpoint,
      ...(typeof rawSidecar.apiKey === 'string' && rawSidecar.apiKey.trim()
        ? { apiKey: rawSidecar.apiKey.trim() }
        : {}),
      timeoutMs:
        Number.isFinite(sidecarTimeoutRaw) &&
        sidecarTimeoutRaw >= 100 &&
        sidecarTimeoutRaw <= 30000
          ? Math.floor(sidecarTimeoutRaw)
          : DEFAULT_ZTAGENT_CONFIG.sidecar!.timeoutMs,
      syncContainment: rawSidecar.syncContainment !== false,
    },
  };
}

/**
 * API/layout-facing shape of the ZTAgent config (audits H8/M10, suspected
 * S6 confirmed): every credential leaves the process only as a boolean
 * "configured" flag. The webhook URL is stripped too — SOAR webhook URLs
 * routinely embed a bearer token in the path/query. SecretRef values
 * (`env:…`, `bao:…`) are also stripped: the reference name itself is
 * operator infrastructure detail non-admins do not need. Server-side
 * save paths restore stored secrets when a redacted shape round-trips
 * (see preserveStoredApiKeys in apps/nextjs/src/lib/router.ts).
 */
export function redactZtAgentConfigForApi(
  config: ZtAgentConfig | null | undefined
): Record<string, unknown> | null {
  if (!config || typeof config !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(config)) as Record<string, any>;
  if (clone.containment && typeof clone.containment === 'object') {
    const { webhookUrl, webhookSecret, ...rest } = clone.containment;
    clone.containment = {
      ...rest,
      webhookConfigured: typeof webhookUrl === 'string' && webhookUrl.length > 0,
      webhookSecretConfigured:
        typeof webhookSecret === 'string' && webhookSecret.length > 0,
    };
  }
  if (clone.opa && typeof clone.opa === 'object') {
    const { apiKey, ...rest } = clone.opa;
    clone.opa = {
      ...rest,
      apiKeyConfigured: typeof apiKey === 'string' && apiKey.length > 0,
    };
  }
  if (clone.sidecar && typeof clone.sidecar === 'object') {
    const { apiKey, ...rest } = clone.sidecar;
    clone.sidecar = {
      ...rest,
      apiKeyConfigured: typeof apiKey === 'string' && apiKey.length > 0,
    };
  }
  return clone;
}

const DESTRUCTIVE_ACTION_RULES: Array<{
  ruleId: string;
  label: string;
  severity: 'contain' | 'block';
  regex: RegExp;
}> = [
  {
    ruleId: 'zt_destructive_rm_root',
    label: 'Destructive filesystem wipe (rm -rf)',
    severity: 'contain',
    regex: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:\/(?:\s|$|\*)|~\/?\*|\/etc\b|\/var\b|\/usr\b)/i,
  },
  {
    ruleId: 'zt_destructive_disk_format',
    label: 'Block device wipe / format (mkfs / dd)',
    severity: 'contain',
    regex: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|dd\s+if=\/dev\/(?:zero|urandom)\s+of=\/dev\/)\b/i,
  },
  {
    ruleId: 'zt_remote_pipe_exec',
    label: 'Remote script pipe to shell (curl/wget | sh)',
    severity: 'contain',
    regex: /\b(?:curl|wget)\b[^|\n;]{0,160}\|\s*(?:ba)?sh\b/i,
  },
  {
    ruleId: 'zt_reverse_shell',
    label: 'Reverse shell / socket redirect pattern',
    severity: 'contain',
    regex: /(?:\/dev\/tcp\/\d+\.\d+\.\d+\.\d+\/\d+|\bnc\s+(?:-e|-c)\s+\/bin\/(?:ba)?sh\b)/i,
  },
  {
    ruleId: 'zt_credential_exfil_etc_shadow',
    label: 'System secret or SSH key exfiltration (/etc/shadow, ~/.ssh)',
    severity: 'block',
    regex: /(?:\/etc\/shadow\b|\/root\/\.ssh\/id_|~\/\.ssh\/id_|\/etc\/axonwall\/secrets\b)/i,
  },
  {
    ruleId: 'zt_privilege_escalation_sudoers',
    label: 'Unauthorized sudoers / SUID tampering',
    severity: 'block',
    regex: /(?:\bchmod\s+[u+]*s\b|\/etc\/sudoers(?:\.d)?\b)/i,
  },
];

/**
 * Normalizes text before signature matching (audit M8) so trivial
 * obfuscations do not evade the scan: Unicode compatibility forms,
 * zero-width characters, `\uXXXX` / `\xXX` escapes, percent-encoding
 * (bounded iterations), shell `$IFS` separators, backslash-escaped
 * letters (`r\m`), and quoted command words (`"rm" -rf /`). Long
 * base64-looking tokens are decoded (bounded count/size) and appended
 * for scanning. This is a lexical signature scan, not a shell parser —
 * it raises the evasion bar, it does not prove a command is safe.
 */
function normalizeForSignatureScan(text: string): string {
  let out = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
  out = out
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
  for (let i = 0; i < 2; i++) {
    try {
      const decoded = decodeURIComponent(out);
      if (decoded === out) break;
      out = decoded;
    } catch {
      break;
    }
  }
  out = out
    .replace(/\$\{IFS\}|\$IFS\b/g, ' ')
    .replace(/\\([A-Za-z])/g, '$1')
    .replace(/(^|\s)["']([A-Za-z][A-Za-z0-9_-]*)["'](?=\s)/g, '$1$2');
  const b64Tokens = out.match(/[A-Za-z0-9+/=_-]{24,}/g) || [];
  const decodedParts: string[] = [];
  for (const token of b64Tokens.slice(0, 16)) {
    if (token.length > 4096) continue;
    try {
      const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
      if (typeof atob !== 'function') continue;
      const decoded = atob(padded);
      // Only scan decodings that look like printable command text.
      if (/^[\x09\x0A\x0D\x20-\x7E]+$/.test(decoded) && /\s/.test(decoded)) {
        decodedParts.push(decoded);
      }
    } catch {}
  }
  return decodedParts.length > 0 ? `${out}\n${decodedParts.join('\n')}` : out;
}

/**
 * Scans prompt text or tool-call arguments for destructive-command / exfiltration
 * signatures modeled after ZTAgent Core's SignatureScanner.
 */
export function scanDestructiveActionSignatures(text: string): ZtAgentDestructiveMatch[] {
  if (!text || typeof text !== 'string') return [];
  const normalized = normalizeForSignatureScan(text.slice(0, 262144));
  const matches: ZtAgentDestructiveMatch[] = [];
  for (const rule of DESTRUCTIVE_ACTION_RULES) {
    if (rule.regex.test(normalized)) {
      matches.push({
        ruleId: rule.ruleId,
        label: rule.label,
        severity: rule.severity,
        // Never echo the matched text back to callers/logs (audit L7).
        excerpt: '[matched]',
      });
    }
  }
  return matches;
}

const TOOL_OUTPUT_SECRET_RULES: Array<{ ruleId: string; label: string; regex: RegExp }> = [
  {
    ruleId: 'zt_output_private_key',
    label: 'PEM private key material in tool output',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?PRIVATE KEY-----/,
  },
  {
    ruleId: 'zt_output_aws_key',
    label: 'Cloud access key in tool output',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    ruleId: 'zt_output_bearer_token',
    label: 'Bearer/JWT secret token in tool output',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
];

/**
 * Post-execution tool output scanner modeled after ZTAgent's "Scan tool output" stage.
 */
export function scanToolOutputSecrets(text: string): ZtAgentDestructiveMatch[] {
  if (!text || typeof text !== 'string') return [];
  const findings: ZtAgentDestructiveMatch[] = [];
  for (const rule of TOOL_OUTPUT_SECRET_RULES) {
    const m = rule.regex.exec(text);
    if (m) {
      findings.push({
        ruleId: rule.ruleId,
        label: rule.label,
        severity: 'block',
        excerpt: '[REDACTED_SECRET]',
      });
    }
  }
  return findings;
}
