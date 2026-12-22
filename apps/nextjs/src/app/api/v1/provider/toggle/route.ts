import { NextResponse } from 'next/server';
import { getProviderAgent } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    // M-3: starting/stopping the provider agent is admin-only. Resolve
    // the caller before any mutation; the middleware alone is not enough
    // if it is ever bypassed.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role !== 'admin') {
      return NextResponse.json(
        { success: false, error: 'Forbidden: admin role required to toggle the provider agent' },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const agent = getProviderAgent();

    if (body.enabled) {
      await agent.start();
    } else {
      await agent.stop();
    }

    const status = await agent.getStatus();
    return NextResponse.json({
      success: true,
      enabled: body.enabled,
      status
    });
  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Failed to toggle the provider agent');
    return NextResponse.json({ success: false, error: message, correlationId }, { status: 500 });
  }
}
