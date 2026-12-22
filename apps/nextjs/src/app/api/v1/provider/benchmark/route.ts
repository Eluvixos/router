import { NextResponse } from 'next/server';
import { getProviderAgent } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    // M-3: benchmarking spends GPU quota and runs a model job — admin-only.
    // Resolve the caller before any mutation; the middleware alone is not
    // enough if it is ever bypassed.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role !== 'admin') {
      return NextResponse.json(
        { success: false, error: 'Forbidden: admin role required to run a provider benchmark' },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const agent = getProviderAgent();
    const model = body.model || 'llama3.1:8b';

    const testPrompt = [
      { role: 'user', content: 'Generate a short 2-sentence confirmation that this local GPU is functioning.' }
    ];

    const result = await agent.executeJob({
      jobId: `bench-${Date.now()}`,
      model,
      messages: testPrompt,
      maxTokens: 60,
      pricePerMTok: 0.50
    });

    const status = await agent.getStatus();

    return NextResponse.json({
      success: true,
      result,
      status
    });
  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Failed to run the provider benchmark');
    return NextResponse.json({ success: false, error: message, correlationId }, { status: 500 });
  }
}
