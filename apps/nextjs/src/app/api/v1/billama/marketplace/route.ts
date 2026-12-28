import { NextResponse } from 'next/server';
import { validateUpstreamHttpEndpoint } from '@eluvixos/router-core/ssrf-guard';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/billama/marketplace — SSRF-guarded proxy to Billama Config
 * Marketplace (`https://billama.net/api/config-marketplace`) for browsing
 * and importing verified routing topologies inside Eluvix Router.
 */
export async function GET(req: Request) {
  const identity = await resolveCallerIdentity(req, { requiredScope: 'chat' });
  if (!identity.ok) {
    return NextResponse.json(
      { error: { message: `Authentication failed (${identity.reason}).`, code: identity.reason } },
      { status: identity.reason === 'insufficient-scope' ? 403 : 401 }
    );
  }

  const baseUrl = (process.env.BILLAMA_BASE_URL || 'https://billama.net')
    .trim()
    .replace(/\/+$/, '');
  const validation = await validateUpstreamHttpEndpoint(baseUrl, { allowLoopbackAndLan: true });
  if (!validation.ok) {
    return NextResponse.json(
      { error: { message: `Invalid BILLAMA_BASE_URL: ${validation.reason}`, code: 'invalid_billama_url' } },
      { status: 400 }
    );
  }

  const incoming = new URL(req.url);
  const query = incoming.searchParams.get('q') || '';
  const target = new URL(`${baseUrl}/api/config-marketplace`);
  if (query) target.searchParams.set('q', query);

  const headers: Record<string, string> = { Accept: 'application/json' };
  const apiKey = process.env.BILLAMA_API_KEY?.trim();
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  try {
    const res = await fetch(target.toString(), {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => ({ listings: [] }));
    return NextResponse.json(body, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      {
        error: {
          message: err instanceof Error ? err.message : 'Billama marketplace unreachable',
          code: 'billama_unreachable',
        },
      },
      { status: 502 }
    );
  }
}
