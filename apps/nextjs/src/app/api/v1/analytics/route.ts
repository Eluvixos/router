import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';
import { getRequestLogs } from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const caller = await resolveCallerIdentity(req);
    // Audit L16: never serve request logs to an unresolved identity —
    // previously !caller.ok fell through as userId 'anonymous'.
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    const isAdmin = caller.role === 'admin';
    const logs = getRequestLogs(100, isAdmin ? undefined : caller.userId); // Get last 100 requests
    
    // Calculate basic analytics
    const totalRequests = logs.length;
    const avgLatency = totalRequests > 0 
      ? Math.round(logs.reduce((acc: number, log: any) => acc + (log.duration_ms || 0), 0) / totalRequests)
      : 0;

    // Estimate cost savings (Assume local saves $0.005 per request vs cloud)
    const localRequests = logs.filter((log: any) => {
      const up = (log.upstream_id || '').toLowerCase();
      return (
        up.includes('ollama') || 
        up.includes('vllm') || 
        up.includes('lemonade') ||
        up.includes('litert') ||
        up.includes('ramalama') ||
        up.includes('switchyard')
      );
    }).length;

    const estimatedSavings = (localRequests * 0.005).toFixed(3);

    return NextResponse.json({
      success: true,
      data: {
        totalRequests,
        avgLatency,
        estimatedSavings,
        logs
      }
    });
  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Failed to load analytics');
    return NextResponse.json({ success: false, error: message, correlationId }, { status: 500 });
  }
}
