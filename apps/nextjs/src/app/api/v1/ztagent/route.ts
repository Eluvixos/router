import { NextResponse } from 'next/server';
import {
  containIdentity,
  getZtAgentSummary,
  listContainedIdentities,
  probeZtAgentSidecar,
  redactZtAgentConfigForApi,
} from '@eluvixos/router-core/ztagent';
import { getConfig } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * ZTAgent status (audit H8): admin-only, config always redacted
 * (sidecar/OPA keys and webhook secret/URL leave only as "configured"
 * flags), summary scoped to what the caller may see, and no live
 * sidecar probe on a plain GET (audit M6) — probing is the explicit
 * admin POST `probe-sidecar` action, or `?probe=1` here for admins.
 */
export async function GET(req: Request) {
  const caller = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
  if (!caller.ok) {
    return NextResponse.json(
      {
        error: {
          message: caller.reason === 'insufficient-scope' ? 'Forbidden scope.' : 'Unauthorized.',
          type: 'authentication_error',
          code: caller.reason,
        },
      },
      { status: caller.reason === 'insufficient-scope' ? 403 : 401 }
    );
  }
  if (caller.role !== 'admin') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: admin role required to view ZTAgent status.',
          type: 'insufficient_role',
          code: 'forbidden_non_admin',
        },
      },
      { status: 403 }
    );
  }

  const config = getConfig();
  const ztAgent = config.ztAgent;
  const summary = getZtAgentSummary();
  const identities = listContainedIdentities();

  const url = new URL(req.url, 'http://localhost');
  const wantProbe = url.searchParams.get('probe') === '1';
  const sidecarStatus =
    wantProbe && ztAgent?.sidecar?.enabled
      ? await probeZtAgentSidecar(ztAgent.sidecar)
      : null;

  return NextResponse.json({
    enabled: Boolean(ztAgent?.enabled),
    config: redactZtAgentConfigForApi(ztAgent || null),
    summary,
    identities,
    ...(sidecarStatus ? { sidecarStatus } : {}),
  });
}

export async function POST(req: Request) {
  const caller = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
  if (!caller.ok) {
    const status = caller.reason === 'insufficient-scope' ? 403 : 401;
    return NextResponse.json(
      {
        error: {
          message:
            status === 403
              ? 'API key lacks required "admin:config" scope.'
              : `Authentication failed (${caller.reason}).`,
          type: 'authentication_error',
          code: caller.reason,
        },
      },
      { status }
    );
  }
  if (caller.role !== 'admin') {
    return NextResponse.json(
      {
        error: {
          message: 'Forbidden: admin role required to manage ZTAgent containment.',
          type: 'insufficient_role',
          code: 'forbidden_non_admin',
        },
      },
      { status: 403 }
    );
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { message: 'Invalid JSON request body.', code: 'invalid_json' } },
      { status: 400 }
    );
  }

  const action = String(body?.action || '').trim();
  const config = getConfig();

  if (action === 'probe-sidecar') {
    const configuredEndpoint = config.ztAgent?.sidecar?.endpoint;
    const requestedEndpoint =
      typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim().replace(/\/+$/, '')
        : undefined;
    const endpoint = requestedEndpoint || configuredEndpoint;
    // Stored sidecar key is only ever sent to the configured endpoint
    // (audit M6): probing a caller-supplied endpoint requires a
    // caller-supplied key, never the stored secret.
    const isConfiguredEndpoint =
      !!endpoint &&
      !!configuredEndpoint &&
      endpoint.replace(/\/+$/, '') === configuredEndpoint.replace(/\/+$/, '');
    const apiKey =
      typeof body?.apiKey === 'string' && body.apiKey.trim()
        ? body.apiKey.trim()
        : isConfiguredEndpoint
          ? config.ztAgent?.sidecar?.apiKey
          : undefined;
    const result = await probeZtAgentSidecar({
      enabled: true,
      endpoint,
      apiKey,
      timeoutMs: Number(body?.timeoutMs) || config.ztAgent?.sidecar?.timeoutMs || 2000,
    });
    return NextResponse.json(result, { status: result.reachable ? 200 : 502 });
  }

  if (action === 'contain') {
    const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
    const reason =
      typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'Manually contained by administrator';
    if (!subject) {
      return NextResponse.json(
        { error: { message: '"subject" is required to contain an identity.', code: 'invalid_subject' } },
        { status: 400 }
      );
    }
    const ttlHours = Number(body?.ttlHours);
    const record = await containIdentity({
      subject,
      reason,
      triggerType: 'manual',
      actorId: caller.userId,
      ...(Number.isFinite(ttlHours) && ttlHours > 0
        ? {
            expiresAt: new Date(
              Date.now() + Math.min(ttlHours, 24 * 30) * 60 * 60 * 1000
            ).toISOString(),
          }
        : {}),
      config: config.ztAgent,
    });
    return NextResponse.json({ success: true, contained: record }, { status: 201 });
  }

  return NextResponse.json(
    {
      error: {
        message: 'Unsupported action. Expected "contain" or "probe-sidecar".',
        code: 'unsupported_action',
      },
    },
    { status: 400 }
  );
}
