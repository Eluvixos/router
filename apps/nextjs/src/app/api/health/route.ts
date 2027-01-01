import { NextResponse } from 'next/server';
import pkg from '../../../../package.json';
import { getSecretaryStoreHealth } from '@/lib/persona-routes';

export const dynamic = 'force-dynamic';

// Liveness/readiness target for the Helm chart's nextjs probes
// (helm/eluvix/templates/deployment-nextjs.yaml). Intentionally trivial:
// it proves the Next.js server is up and routing, nothing more.
// The version is read from apps/nextjs/package.json so a running instance
// always reports the release it was built from (hunt-2 M13); it cannot
// drift from the docs the way a hardcoded badge can.
export async function GET(req?: Request) {
  const secretaryStores = getSecretaryStoreHealth();
  const degraded = secretaryStores.degraded;
  // Default stays HTTP 200 for liveness probes; ?ready=1 is the
  // readiness form and returns 503 while a secretary store is
  // degraded (in-memory fallback = data loss on restart).
  // req is optional for direct unit-test calls; no request means
  // liveness form, never the readiness form.
  const readyProbe =
    req !== undefined && new URL(req.url).searchParams.get('ready') === '1';
  return NextResponse.json(
    {
      status: degraded ? 'degraded' : 'ok',
      service: 'eluvix-nextjs',
      version: pkg.version,
      secretaryStores,
    },
    { status: readyProbe && degraded ? 503 : 200 }
  );
}
