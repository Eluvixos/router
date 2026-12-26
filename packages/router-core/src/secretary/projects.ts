/**
 * Secretary projects scope provider (Phase 1c).
 *
 * Paperclip / GitHub / Multica-delegation read context as assembler
 * sources. Source names match the manifest templates exactly
 * (`paperclip`, `github`, `delegation` — Multica is the delegation
 * backend, so its manifest source is `delegation`, not `multica`),
 * which means the assembler denies an ungranted source BEFORE any
 * fetch: a projects packet can never be read under a health/personal
 * manifest, and the denial is audit-logged by source + reason.
 *
 * All egress reuses the existing domain connectors: base URLs are
 * SSRF-validated (metadata/link-local blocked, http loopback-only,
 * embedded credentials refused), fetches go through the pinned-DNS
 * fetch, and credentials are SecretRefs resolved via
 * `resolveUpstreamSecret` inside the connectors, sent only as an
 * Authorization header to the configured origin. Secrets never enter
 * packet text, citations, or error strings (connector summaries are
 * sanitized upstream; packet text is built only from summary fields).
 *
 * Server-only module (connectors pull in pinned fetch / secrets):
 * never import from browser/client code.
 */
import {
  createGitHubConnector,
  createPaperclipConnector,
  runConnector,
  type ConnectorFetch,
  type ConnectorSummary,
  type ConnectorsConfig,
  type DomainConnector,
} from '../connectors.js';
import {
  createDelegationConnector,
  type DelegationConfig,
  type DelegationStore,
  type MulticaClient,
} from '../delegation.js';
import type { AssemblerSource, ContextPacket } from './assembler.js';
import type { ScopeManifest } from './manifest.js';

/** Manifest source names this provider serves (projects + briefing templates). */
export const PROJECTS_SOURCE_NAMES = ['paperclip', 'github', 'delegation'] as const;
export type ProjectsSourceName = (typeof PROJECTS_SOURCE_NAMES)[number];

export interface ProjectsSourceDeps {
  /** Operator connector config (paperclip/github). */
  connectors?: ConnectorsConfig;
  /** Delegation (Multica) config. */
  delegation?: DelegationConfig;
  /** Delegation store override (tests / degraded in-memory fallback). */
  delegationStore?: DelegationStore;
  /** Multica client override (tests; default is the harness CLI path). */
  multicaClient?: MulticaClient;
  /** Fetch override (tests mock this; default is pinned-DNS fetch). */
  fetchImpl?: ConnectorFetch;
  /** Per-connector timeout. Default: connectors.timeoutMs or 8000. */
  timeoutMs?: number;
  /** Delta window start (ISO) passed to connectors. */
  since?: string | null;
  now?: () => Date;
  /**
   * Restrict to a subset of sources. The briefing path uses
   * ['paperclip', 'github'] because delegated work already arrives as
   * its own briefing section packet (source `delegation`).
   */
  sources?: ProjectsSourceName[];
}

function packetText(summary: ConnectorSummary): string {
  const lines = [summary.headline];
  for (const delta of summary.deltas) lines.push(`Changed: ${delta}`);
  for (const blocker of summary.blockers) lines.push(`Blocker: ${blocker}`);
  for (const action of summary.nextActions) lines.push(`Needs you: ${action}`);
  if (summary.status !== 'ok' && summary.error) {
    lines.push(`Status: ${summary.status} (${summary.error})`);
  }
  return lines.join('\n').slice(0, 4000);
}

function summaryPacket(
  source: ProjectsSourceName,
  manifest: ScopeManifest,
  summary: ConnectorSummary,
  now: Date
): ContextPacket {
  const asOf = summary.asOf || now.toISOString();
  return {
    packetId: `pkt_projects_${source}_${Date.parse(asOf) || now.getTime()}`,
    source,
    scope: manifest.scope,
    kind: 'live',
    capturedAt: asOf,
    checkedAt: now.toISOString(),
    confidence: summary.status === 'ok' ? 0.9 : 0.5,
    sensitivity: 'personal',
    text: packetText(summary),
    // Provenance without URLs/secrets: connector source label + as-of.
    citation: `${source}:${summary.source}@${asOf}`,
  };
}

/**
 * Build assembler sources for the projects scope. Descriptors are
 * always returned for the requested source names (even when a backend
 * is unconfigured) so the assembler can audit a denial; an
 * unconfigured backend's fetch resolves to no packets without any
 * network egress, and a configured backend is only contacted after
 * the manifest grant check passes inside `assembleContext`.
 */
export function projectsAssemblerSources(input: {
  ownerId: string;
  manifest: ScopeManifest;
  deps?: ProjectsSourceDeps;
}): AssemblerSource[] {
  const deps = input.deps ?? {};
  const wanted = new Set<ProjectsSourceName>(deps.sources ?? PROJECTS_SOURCE_NAMES);
  const timeoutMs = deps.timeoutMs ?? deps.connectors?.timeoutMs ?? 8000;
  const nowOf = () => (deps.now ? deps.now() : new Date());

  const make = (
    source: ProjectsSourceName,
    configured: boolean,
    connector: () => DomainConnector
  ): AssemblerSource => ({
    source,
    fetch: async (): Promise<ContextPacket[]> => {
      if (!configured) return [];
      const now = nowOf();
      const summary = await runConnector(
        connector(),
        { userId: input.ownerId, since: deps.since ?? null, now },
        timeoutMs
      );
      return [summaryPacket(source, input.manifest, summary, now)];
    },
  });

  const sources: AssemblerSource[] = [];
  if (wanted.has('paperclip')) {
    const cfg = deps.connectors?.paperclip;
    sources.push(
      make('paperclip', Boolean(cfg && cfg.enabled !== false), () =>
        createPaperclipConnector(cfg ?? {}, deps.fetchImpl)
      )
    );
  }
  if (wanted.has('github')) {
    const cfg = deps.connectors?.github;
    const repos = (cfg?.repos ?? []).filter(
      (r) => typeof r === 'string' && r.trim().length > 0
    );
    sources.push(
      make('github', Boolean(cfg && cfg.enabled !== false && repos.length > 0), () =>
        createGitHubConnector(cfg ?? {}, deps.fetchImpl)
      )
    );
  }
  if (wanted.has('delegation')) {
    const cfg = deps.delegation;
    sources.push(
      make(
        'delegation',
        Boolean(cfg && cfg.enabled !== false && (cfg.multica || deps.multicaClient)),
        () =>
          createDelegationConnector({
            config: cfg,
            client: deps.multicaClient,
            store: deps.delegationStore,
          })
      )
    );
  }
  return sources;
}

/** True when the manifest grants at least one projects source. */
export function manifestGrantsProjectsSource(manifest: ScopeManifest): boolean {
  const granted = new Set(manifest.readableSources.map((s) => s.source));
  return PROJECTS_SOURCE_NAMES.some((name) => granted.has(name));
}
