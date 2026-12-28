import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';
import { inspectRamalamaCli } from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const inspection = await inspectRamalamaCli({ timeoutMs: 4000 });
    return NextResponse.json({
      success: true,
      ...inspection,
    });
  } catch (error) {
    const err = error as Error;
    const { message, correlationId } = safeApiError(err, 'Failed to inspect model');
    return NextResponse.json({ success: false, error: message, correlationId }, { status: 500 });
  }
}
