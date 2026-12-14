import { NextResponse } from 'next/server';
import {
  detectUpstreamModelDetails,
  inspectRamalamaCli,
  probeEndpointTlsFingerprint,
  UpstreamConfig,
} from '@eluvix/router-core';
import { getRouter, getConfig, saveConfig, redactConfigForApi } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { eluvixPeerEndpointProblem, normalizeSha256Fingerprint } from '@eluvix/router-core/eluvix-peer';

// Audit M5: per-caller rate limit for detect/probe (in-process).
const detectHits = new Map<string, number[]>();
function detectRateLimited(key: string): boolean {
  const now = Date.now();
  const hits = (detectHits.get(key) || []).filter((ts) => now - ts < 60_000);
  if (hits.length >= 30) {
    detectHits.set(key, hits);
    return true;
  }
  hits.push(now);
  detectHits.set(key, hits);
  if (detectHits.size > 1000) detectHits.clear();
  return false;
}

import dns from 'node:dns/promises';

export const dynamic = 'force-dynamic';

function isMetadataHost(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/^\[|\]$/g, '').trim();
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMatch) {
      const high = parseInt(hexMatch[1], 16);
      const low = parseInt(hexMatch[2], 16);
      host = `${(high >>> 8) & 255}.${high & 255}.${(low >>> 8) & 255}.${low & 255}`;
    } else {
      host = mapped;
    }
  }
  // Audit H3: cover Alibaba/AWS IPv6 IMDS, unspecified, NAT64-embedded
  // metadata and link-local, not just 169.254.169.254. (Integer/hex IPv4
  // forms are normalized to dotted-quad by the URL parser.)
  return (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === '100.100.100.200' ||
    host === 'fd00:ec2::254' ||
    host === '0.0.0.0' ||
    host.startsWith('0.') ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('64:ff9b:') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === 'instance-data' ||
    host.endsWith('.internal')
  );
}

async function isMetadataEndpoint(hostname: string): Promise<boolean> {
  if (isMetadataHost(hostname)) return true;
  try {
    const records = await dns.lookup(hostname, { all: true });
    for (const rec of records) {
      if (isMetadataHost(rec.address)) return true;
    }
  } catch {}
  return false;
}

export async function POST(req: Request) {
  try {
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    if (detectRateLimited(`${caller.role}:${caller.userId}`)) {
      return NextResponse.json({ success: false, error: 'Too many detect requests; retry shortly' }, { status: 429 });
    }
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ success: false, error: 'Invalid request body' }, { status: 400 });
    }

    // If batch detect across all configured upstreams requested
    if (body.all) {
      // Audit H4: batch detect persists config — admin only.
      if (caller.role !== 'admin') {
        return NextResponse.json(
          { success: false, error: 'Forbidden: only admin can run batch detection' },
          { status: 403 }
        );
      }
      const router = getRouter();
      const detectedMap = await router.detectAllModels(5000);

      // Merge (never overwrite) into a freshly read config to avoid
      // lost-update against concurrent saves; cap the merged list.
      const currentConfig = getConfig();
      let updatedAny = false;
      const updatedUpstreams = currentConfig.upstreams.map(u => {
        const found = detectedMap[u.id];
        if (found && found.length > 0) {
          const merged = Array.from(new Set([...(u.models || []), ...found])).slice(0, 512);
          if (merged.length !== (u.models || []).length) updatedAny = true;
          return { ...u, models: merged };
        }
        return u;
      });

      if (updatedAny) {
        saveConfig({ ...currentConfig, upstreams: updatedUpstreams });
      }

      const returnedConfig = getConfig();

      return NextResponse.json({
        success: true,
        detected: detectedMap,
        // Admins see the raw config; everyone else gets the redacted
        // shape (audit M-29: apiKeyConfigured flags, never the keys).
        // redactConfigForApi clones, so the live config is never mutated.
        config: caller.role === 'admin' ? returnedConfig : redactConfigForApi(returnedConfig)
      });
    }

    // Validate endpoint if provided directly (allow local/LAN LLM servers, cli://, and acp://, block cloud metadata)
    const rawEndpoint = String(body.endpoint || '');
    if (body.endpoint && !rawEndpoint.startsWith('cli://') && !rawEndpoint.startsWith('acp://')) {
      try {
        const u = new URL(body.endpoint);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return NextResponse.json(
            { success: false, error: 'Only http and https endpoint protocols are supported' },
            { status: 400 }
          );
        }
        if (await isMetadataEndpoint(u.hostname)) {
          return NextResponse.json(
            { success: false, error: 'Access to cloud metadata addresses is blocked' },
            { status: 403 }
          );
        }
      } catch {
        return NextResponse.json(
          { success: false, error: 'Invalid endpoint URL provided' },
          { status: 400 }
        );
      }
    }

    // Audit H2/H3: non-admins may only detect a saved upstream by id,
    // with its saved endpoint/TLS/auth config. Arbitrary endpoints,
    // eluvixPeer overrides, harness changes and supplied credentials are
    // admin-only (SSRF oracle + pin-downgrade otherwise).
    if (caller.role !== 'admin') {
      if (body.eluvixPeer !== undefined || body.harness !== undefined || (typeof body.apiKey === 'string' && body.apiKey.length > 0)) {
        return NextResponse.json(
          { success: false, error: 'Forbidden: only admin can override peer/TLS/auth settings during detection' },
          { status: 403 }
        );
      }
      const savedForCaller = body.id
        ? getConfig().upstreams.find((u) => u.id === body.id)
        : undefined;
      if (!savedForCaller) {
        return NextResponse.json(
          { success: false, error: 'Forbidden: only admin can probe arbitrary endpoints' },
          { status: 403 }
        );
      }
    }
    if (body.eluvixPeer?.authMode === 'admin-password') {
      return NextResponse.json(
        { success: false, error: "eluvixPeer.authMode 'admin-password' was removed; use a scoped elx_ API key" },
        { status: 400 }
      );
    }

    // Single upstream detect: either by ID or by passed config object
    let targetUpstream: UpstreamConfig | undefined;
    if (body.id) {
      const currentConfig = getConfig();
      const saved = currentConfig.upstreams.find(u => u.id === body.id);
      if (saved) {
        if (body.type && body.type !== saved.type && caller.role !== 'admin') {
          return NextResponse.json(
            { success: false, error: 'Forbidden: only admin can change upstream type during detection' },
            { status: 403 }
          );
        }
        const endpointChanged = Boolean(body.endpoint && body.endpoint.trim() !== saved.endpoint.trim());
        if (endpointChanged && caller.role !== 'admin') {
          return NextResponse.json(
            { success: false, error: 'Forbidden: only admin can probe alternate endpoints for saved upstreams' },
            { status: 403 }
          );
        }
        targetUpstream = {
          ...saved,
          endpoint: body.endpoint || saved.endpoint,
          type: saved.type,
          harness: body.harness || saved.harness,
          ...(body.eluvixPeer || saved.eluvixPeer
            ? { eluvixPeer: { ...(saved.eluvixPeer || {}), ...(body.eluvixPeer || {}) } }
            : {}),
          // Never send a stored API key to a newly changed endpoint host
          apiKey: endpointChanged ? body.apiKey : (body.apiKey || saved.apiKey)
        };
      }
    }

    if (!targetUpstream && body.endpoint) {
      targetUpstream = {
        id: body.id || 'custom-detect',
        name: body.name || 'Custom Node',
        type: body.type || (rawEndpoint.startsWith('acp://') ? 'harness' : 'openai-compatible'),
        endpoint: body.endpoint,
        apiKey: body.apiKey,
        priority: 1,
        models: [],
        ...(body.harness ? { harness: body.harness } : {}),
        ...(body.eluvixPeer ? { eluvixPeer: body.eluvixPeer } : {})
      };
    }

    if (!targetUpstream) {
      return NextResponse.json(
        { success: false, error: 'Please specify an upstream ID or endpoint URL to detect models from.' },
        { status: 400 }
      );
    }

    // Audit H6/C1 guards before any credential is sent to a peer.
    if (targetUpstream.type === 'eluvix') {
      const problem = eluvixPeerEndpointProblem(targetUpstream.endpoint);
      if (problem) {
        return NextResponse.json({ success: false, error: problem }, { status: 400 });
      }
      const peer = targetUpstream.eluvixPeer;
      if (
        peer?.allowSelfSignedLan === true &&
        !normalizeSha256Fingerprint(peer.tlsFingerprintSha256) &&
        !(typeof peer.caCertPem === 'string' && peer.caCertPem.trim())
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              'allowSelfSignedLan requires a verified tlsFingerprintSha256 pin or caCertPem; probe the certificate and confirm its fingerprint first',
          },
          { status: 400 }
        );
      }
    }

    let tlsCertificate: Awaited<ReturnType<typeof probeEndpointTlsFingerprint>> | undefined;
    let tlsProbeError: string | undefined;
    if (
      body.probeTls === true &&
      typeof targetUpstream.endpoint === 'string' &&
      /^https:\/\//i.test(targetUpstream.endpoint.trim())
    ) {
      if (caller.role !== 'admin') {
        return NextResponse.json(
          { success: false, error: 'Forbidden: only admin can probe remote TLS certificates' },
          { status: 403 }
        );
      }
      try {
        tlsCertificate = await probeEndpointTlsFingerprint(targetUpstream.endpoint.trim(), {
          timeoutMs: 4000,
          allowLoopbackAndLan: true,
        });
      } catch (err: any) {
        tlsProbeError = 'Failed to probe remote TLS certificate';
      }
      // Audit H1: probe-only by default — return the fingerprint for
      // out-of-band verification WITHOUT running discovery (which would
      // send the peer credential to the just-probed, unconfirmed cert).
      // Discovery proceeds only when the caller explicitly confirms the
      // exact fingerprint it verified.
      const confirmedPin = normalizeSha256Fingerprint(body.confirmedTlsFingerprintSha256);
      const probedPin = normalizeSha256Fingerprint(tlsCertificate?.fingerprintSha256);
      if (!confirmedPin || !probedPin || confirmedPin !== probedPin) {
        return NextResponse.json({
          success: Boolean(tlsCertificate),
          id: targetUpstream.id,
          endpoint: targetUpstream.endpoint,
          models: [],
          details: [],
          count: 0,
          probeOnly: true,
          ...(tlsCertificate ? { tlsCertificate } : {}),
          ...(tlsProbeError ? { tlsProbeError } : {}),
          message:
            'TLS certificate probed. Verify the fingerprint against the value shown on the GPU node, then confirm it to pin and detect models. No credential was sent.',
        });
      }
      targetUpstream = {
        ...targetUpstream,
        eluvixPeer: {
          ...(targetUpstream.eluvixPeer || {}),
          tlsFingerprintSha256: tlsCertificate!.fingerprintSha256,
        },
      };
    }

    const discovery = await detectUpstreamModelDetails(targetUpstream, 5000);

    if (discovery.models.length === 0 && targetUpstream.type === 'ramalama') {
      const cliResult = await inspectRamalamaCli({ timeoutMs: 3500 });
      if (cliResult.installed && cliResult.models.length > 0) {
        const cliModels = cliResult.models.map((m) => m.name);
        const cliDetails = cliResult.models.map((m) => ({
          id: m.name,
          name: m.name,
          size:
            typeof m.size === 'number'
              ? `${(m.size / (1024 * 1024 * 1024)).toFixed(1)} GB`
              : m.size,
          recipe: 'ramalama-oci',
          labels: ['OCI Store'],
        }));
        return NextResponse.json({
          success: true,
          id: targetUpstream.id,
          endpoint: targetUpstream.endpoint,
          models: cliModels,
          details: cliDetails,
          count: cliModels.length,
          offlineCached: true,
          cliVersion: cliResult.version,
          containers: cliResult.containers,
          message: `Discovered ${cliModels.length} locally pulled OCI model(s) via ramalama CLI.`,
        });
      }
    }

    return NextResponse.json({
      success: true,
      id: targetUpstream.id,
      endpoint: targetUpstream.endpoint,
      models: discovery.models,
      details: discovery.details,
      count: discovery.models.length,
      ...(tlsCertificate ? { tlsCertificate } : {}),
      ...(tlsProbeError ? { tlsProbeError } : {}),
      message: discovery.models.length > 0
        ? `Successfully detected ${discovery.models.length} model(s).`
        : 'No models detected. Make sure the server is running and the endpoint/TLS settings are correct.'
    });
  } catch (error) {
    // Audit L5: do not echo raw errors (they embed endpoints/credentials).
    console.error('[detect-models] failed:', (error as Error)?.name || 'Error');
    return NextResponse.json({ success: false, error: 'Model detection failed' }, { status: 500 });
  }
}
