import { NextResponse } from 'next/server';
import { orchestratorManager } from '@/lib/orchestration/manager';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    // L-4: orchestrator/host state is admin/operator-only. Read-only
    // sessions get 403; unauthenticated callers get 401.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role === 'readonly') {
      return NextResponse.json(
        { success: false, error: 'Forbidden: read-only users cannot view orchestrator status' },
        { status: 403 }
      );
    }

    const status = await orchestratorManager.getStatus();
    return NextResponse.json({
      success: true,
      ...status
    });
  } catch (error: any) {
    const { message, correlationId } = safeApiError(error, 'Failed to query orchestrator status');
    return NextResponse.json({
      success: false,
      error: message,
      correlationId
    }, { status: 500 });
  }
}
