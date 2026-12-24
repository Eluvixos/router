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
export async function GET() {
  const secretaryStores = getSecretaryStoreHealth();
  return NextResponse.json({
    status: secretaryStores.degraded ? 'degraded' : 'ok',
    service: 'eluvix-nextjs',
    version: pkg.version,
    secretaryStores,
  });
}
