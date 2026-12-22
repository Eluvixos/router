import { NextResponse } from 'next/server';
import { ensureExamplesSeeded, listExampleConflicts, EXAMPLE_LAYOUTS } from '@/lib/layouts';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

/** Preview which existing files a restore would overwrite. */
export async function GET() {
  return NextResponse.json({ conflicts: listExampleConflicts(), count: EXAMPLE_LAYOUTS.length });
}

export async function POST(req: Request) {
  try {
    // L-5: restoring examples overwrites layout files — verify the caller
    // in-handler (not middleware-only) and refuse read-only callers.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role === 'readonly') {
      return NextResponse.json(
        { error: 'Forbidden: read-only users cannot restore example layouts' },
        { status: 403 }
      );
    }

    const overwritten = ensureExamplesSeeded(true);
    return NextResponse.json({
      success: true,
      message: `Restored ${EXAMPLE_LAYOUTS.length} example templates`,
      count: EXAMPLE_LAYOUTS.length,
      overwritten
    });
  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Failed to restore example layouts');
    return NextResponse.json({ error: message, correlationId }, { status: 500 });
  }
}
