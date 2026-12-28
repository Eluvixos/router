import { NextResponse } from 'next/server';
import { discoverAntigravityModels } from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    // Audit L16: in-handler auth (middleware alone is not the gate),
    // and refresh=true spawns the Antigravity CLI — admin/operator
    // only. Readonly callers get the cached catalog.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json(
        { error: { message: 'Unauthorized' } },
        { status: 401 }
      );
    }
    const { searchParams } = new URL(req.url);
    const forceRefresh =
      searchParams.get('refresh') === 'true' &&
      (caller.role === 'admin' || caller.role === 'operator');
    const cliPath = searchParams.get('cliPath') || 'agy';

    // Validate cliPath is safe
    const safeCli = cliPath === 'agy' || cliPath === 'antigravity' ? cliPath : 'agy';
    const result = await discoverAntigravityModels(safeCli, forceRefresh);

    return NextResponse.json(result);
  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Failed to discover Antigravity models');
    return NextResponse.json(
      { error: { message }, correlationId },
      { status: 500 }
    );
  }
}
