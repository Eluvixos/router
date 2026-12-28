import { NextResponse } from 'next/server';
import {
  unblockContainedIdentity,
  unblockSidecarIdentity,
} from '@eluvixos/router-core/ztagent';
import { getConfig } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function DELETE(
  req: Request,
  context: { params: Promise<{ subject: string }> }
) {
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
          message: 'Forbidden: admin role required to unblock contained identities.',
          type: 'insufficient_role',
          code: 'forbidden_non_admin',
        },
      },
      { status: 403 }
    );
  }

  const { subject } = await context.params;
  const decodedSubject = decodeURIComponent(subject || '').trim();
  if (!decodedSubject) {
    return NextResponse.json(
      { error: { message: 'Missing identity subject.', code: 'invalid_subject' } },
      { status: 400 }
    );
  }

  const unblockedLocal = unblockContainedIdentity(decodedSubject, caller.userId);
  const config = getConfig();
  const sidecarResult = config.ztAgent?.sidecar?.enabled
    ? await unblockSidecarIdentity(config.ztAgent.sidecar, decodedSubject)
    : undefined;

  return NextResponse.json({
    success: unblockedLocal || Boolean(sidecarResult?.unblocked),
    subject: decodedSubject,
    unblockedLocal,
    ...(sidecarResult ? { sidecar: sidecarResult } : {}),
  });
}
