import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';
import { orchestratorManager, DeploymentTier } from '@/lib/orchestration/manager';
import { reloadConfig } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    // Audit S12 (partial): named keys need admin:config to deploy;
    // session admin/operator behaviour is unchanged pending an
    // explicit decision on the operator role's host-control reach.
    const identity = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
    // Defense in depth: the middleware already 401s unauthenticated API
    // callers and blocks forged elx_ tokens for this path, but this
    // handler must not deploy for a caller with no valid identity if the
    // middleware is ever bypassed.
    if (!identity.ok) {
      return NextResponse.json(
        {
          success: false,
          error: 'Unauthorized',
          logs: ['✗ Unauthorized']
        },
        { status: 401 }
      );
    }
    if (identity.ok && identity.role === 'readonly') {
      return NextResponse.json(
        {
          success: false,
          error: 'Forbidden: read-only users cannot deploy router configurations',
          logs: ['✗ Forbidden: read-only users cannot deploy router configurations']
        },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    
    // Normalize target tier (default to k3d, or compose/docker/local)
    const tier: DeploymentTier = body.tier || 'k3d';

    // Normalize compiled configs (can be passed at root or in body.compiledConfigs)
    const compiledConfigs = body.compiledConfigs || {
      eluvixJson: body.eluvixJson,
      bifrostYaml: body.bifrostYaml,
      agentRouterJson: body.agentRouterJson,
      agentGatewayJson: body.agentGatewayJson,
      privacyGuardSetup: body.privacyGuardSetup,
      semanticRouterSetup: body.semanticRouterSetup,
      observabilitySetup: body.observabilitySetup,
      antigravityConfig: body.antigravityConfig,
      codexConfig: body.codexConfig,
      claudeCodeConfig: body.claudeCodeConfig,
      rawRouterConfig: body.rawRouterConfig
    };

    const result = await orchestratorManager.deploy({
      tier,
      compiledConfigs
    });

    if ((tier === 'local' || tier === 'docker' || tier === 'compose') && result.success) {
      try {
        reloadConfig();
        result.logs.push('✓ Reloaded active in-memory Next.js Switchyard router configuration.');
      } catch {}
    }

    return NextResponse.json({
      success: result.success,
      tier: result.tier,
      message: result.message,
      logs: result.logs,
      durationMs: result.durationMs
    });
  } catch (error: any) {
    return NextResponse.json({
      success: false,
      error: safeApiError(error, 'Deployment failed').message,
      logs: [error.message]
    }, { status: 500 });
  }
}
