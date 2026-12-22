import { NextResponse } from 'next/server';
import { orchestratorManager } from '@/lib/orchestration/manager';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const identity = await resolveCallerIdentity(req);
    // Defense in depth: the middleware already 401s unauthenticated API
    // callers and blocks forged elx_ tokens for this path, but this
    // handler must not drive k3d/kubectl/helm for a caller with no valid
    // identity if the middleware is ever bypassed. Same check as
    // orchestrator/deploy.
    if (!identity.ok) {
      return NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401 }
      );
    }
    if (identity.ok && identity.role === 'readonly') {
      return NextResponse.json(
        {
          success: false,
          error: 'Forbidden: read-only users cannot manage clusters'
        },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = body.action || 'status';

    if (!['create', 'delete', 'start', 'stop', 'status'].includes(action)) {
      return NextResponse.json({
        success: false,
        error: `Invalid cluster action: ${action}. Allowed: create, delete, start, stop, status.`
      }, { status: 400 });
    }

    const res = await orchestratorManager.manageCluster(action as any);

    return NextResponse.json({
      success: res.success,
      action,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs
    });
  } catch (error: any) {
    const { message, correlationId } = safeApiError(error, 'Cluster action failed');
    return NextResponse.json({
      success: false,
      error: message,
      correlationId
    }, { status: 500 });
  }
}
