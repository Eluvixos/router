import { NextResponse } from 'next/server';
import { readLayout, sanitizeSlug, setLastActiveLayoutSlug, getLastActiveLayoutSlug, LayoutError } from '@/lib/layouts';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json({ activeSlug: getLastActiveLayoutSlug() });
}

export async function PUT(req: Request) {
  try {
    // L-5: setting the active layout is a mutation — verify the caller
    // in-handler (not middleware-only) and refuse read-only callers.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role === 'readonly') {
      return NextResponse.json(
        { error: 'Forbidden: read-only users cannot change the active layout' },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const slug = sanitizeSlug(body.slug);
    if (!readLayout(slug)) {
      return NextResponse.json({ error: `Layout "${slug}" not found` }, { status: 404 });
    }
    setLastActiveLayoutSlug(slug);
    return NextResponse.json({ success: true, activeSlug: slug });
  } catch (err: any) {
    if (err instanceof LayoutError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.statusCode });
    }
    const { message, correlationId } = safeApiError(err, 'Failed to set active layout');
    return NextResponse.json({ error: message, correlationId }, { status: 500 });
  }
}
