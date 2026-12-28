import { NextResponse } from 'next/server';
import { getProviderAgent } from '@/lib/router';
import { getProviderSettings } from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    // M-3: provider config holds the node token and pricing — admin-only.
    // Resolve the caller BEFORE updateConfig; the previous code mutated
    // first and only resolved the identity afterwards for redaction.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role !== 'admin') {
      return NextResponse.json(
        { success: false, error: 'Forbidden: admin role required to update provider config' },
        { status: 403 }
      );
    }

    const body = await req.json();
    const agent = getProviderAgent();

    agent.updateConfig({
      serverUrl: body.serverUrl,
      // The settings GET is redacted (M-29), so the form posts an empty
      // token when the operator didn't type a new one: empty means "keep
      // the stored token", never "clear it". Omitting the field entirely
      // is what preserves it — updateConfig spreads its argument.
      ...(typeof body.nodeToken === 'string' && body.nodeToken.length > 0
        ? { nodeToken: body.nodeToken }
        : {}),
      nodeName: body.nodeName,
      engineUrl: body.engineUrl,
      engineType: body.engineType,
      pricingMode: body.pricingMode,
      floorPriceIn: typeof body.floorPriceIn === 'number' ? body.floorPriceIn : undefined,
      floorPriceOut: typeof body.floorPriceOut === 'number' ? body.floorPriceOut : undefined,
      pauseOnUserActive: Boolean(body.pauseOnUserActive),
      maxGpuTempC: body.maxGpuTempC || 82,
      maxConcurrency: body.maxConcurrency || 1,
    });

    const rawSettings = getProviderSettings();
    const status = await agent.getStatus();

    // Same redaction as the status GET: the node_token authenticates this
    // node to the external provider network and must not leak to operators
    // through the config POST's read-back. `caller` was resolved (and
    // admin-checked) before the mutation above.
    const isAdmin = caller.ok && caller.role === 'admin';
    const settings = rawSettings
      ? {
          ...rawSettings,
          node_token: isAdmin ? rawSettings.node_token : (rawSettings.node_token ? '[REDACTED]' : ''),
        }
      : rawSettings;

    return NextResponse.json({
      success: true,
      settings,
      status
    });
  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Failed to update provider config');
    return NextResponse.json({ success: false, error: message, correlationId }, { status: 500 });
  }
}
