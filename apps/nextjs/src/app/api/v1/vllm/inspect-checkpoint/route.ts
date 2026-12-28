import { NextResponse } from 'next/server';
import { inspectSafetensorsCheckpoint } from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

/**
 * Zero-VRAM `.safetensors` Header Inspector (`POST /api/v1/vllm/inspect-checkpoint`).
 * Reads ONLY the 8-byte length prefix + JSON metadata header of local shards plus
 * `config.json` (zero tensor weights loaded into RAM or VRAM) to compute true per-dtype
 * and per-component footprints and recommend selective UVA/C2C offload flags.
 *
 * Restricted to admin callers because it reads arbitrary host checkpoint paths.
 */
export async function POST(req: Request) {
  // Audit M30: role alone is not enough — a chat-scoped named key whose
  // entry carries role 'admin' must not read arbitrary host paths.
  // Named keys need the admin:config scope; session/admin callers are
  // unaffected (scope is only checked for elx_ keys).
  const caller = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
  if (!caller.ok) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  if (caller.role !== 'admin') {
    return NextResponse.json(
      { success: false, error: 'Forbidden: admin role required to inspect host checkpoint directories.' },
      { status: 403 }
    );
  }

  let body: Record<string, any>;
  try {
    body = (await req.json()) as Record<string, any>;
  } catch {
    return NextResponse.json(
      { success: false, error: 'Malformed JSON body.' },
      { status: 400 }
    );
  }

  const checkpointDir = typeof body?.checkpointDir === 'string' ? body.checkpointDir : '';
  const availableVramGb =
    typeof body?.availableVramGb === 'number' && Number.isFinite(body.availableVramGb)
      ? body.availableVramGb
      : undefined;

  try {
    const inspection = inspectSafetensorsCheckpoint(checkpointDir, { availableVramGb });
    return NextResponse.json({
      success: true,
      inspection,
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Failed to inspect safetensors checkpoint directory.',
      },
      { status: 400 }
    );
  }
}
