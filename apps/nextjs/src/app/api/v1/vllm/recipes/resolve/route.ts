import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';
import {
  detectGpuHardware,
  type GpuInfo,
  fetchVllmRecipeMetadata,
  generateLmCacheConfigYaml,
  generateVllmRecipeComposeOverrideYaml,
  generateVllmRecipeLaunchScript,
  isLmCacheActive,
  mapGpuInfoToVllmRecipeHardware,
  normalizeVllmOffloadConfig,
  resolveVllmRecipe,
  sanitizeVllmRecipeSlug,
  toVllmRecipeConfig,
  validateVllmRecipeHfId,
  type VllmRecipeHub,
} from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

// Audit S13: extraArgs are shell-escaped (escapeShellArg) and
// JSON-encoded into compose YAML downstream, so they cannot break out
// of the generated script/YAML — but they CAN inject arbitrary vLLM
// serve flags into a script an operator may run. Deny flags that load
// code, read/write arbitrary files, weaken auth/TLS, or rebind the
// server; cap count/length and reject control characters outright.
const DENIED_EXTRA_ARG_FLAGS = new Set([
  '--trust-remote-code',
  '--host',
  '--port',
  '--api-key',
  '--ssl-keyfile',
  '--ssl-certfile',
  '--ssl-ca-certs',
  '--chat-template',
  '--download-dir',
  '--model',
  '--tokenizer',
  '--served-model-name',
  '--config',
  '--lora-modules',
  '--enable-lora',
  '--tool-call-parser',
  '--reasoning-parser',
  '--generation-config',
  '--hf-token',
  '--revision',
  '--code-revision',
  '--tokenizer-revision',
]);

function validateExtraArgs(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new Error('extraArgs must be an array of at most 32 strings.');
  }
  return raw.map((a) => {
    if (typeof a !== 'string' || a.length === 0 || a.length > 256 || /[\u0000-\u001f\u007f]/.test(a)) {
      throw new Error('Each extraArg must be a string of 1-256 chars with no control characters.');
    }
    const flag = a.split('=', 1)[0].trim().toLowerCase();
    if (DENIED_EXTRA_ARG_FLAGS.has(flag)) {
      throw new Error(`extraArgs may not set ${flag}.`);
    }
    return a;
  });
}

export async function POST(req: Request) {
  // Audit M29/M30 pattern: readonly sessions are blocked in-handler
  // (middleware also lists the prefix), and named keys need
  // admin:config — a chat-scoped key must not trigger recipe fetches,
  // GPU probing, and launch-script generation.
  const caller = await resolveCallerIdentity(req, { requiredScope: 'admin:config' });
  if (!caller.ok) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  if (caller.role === 'readonly') {
    return NextResponse.json(
      { success: false, error: 'Forbidden: read-only users cannot resolve vLLM recipes.' },
      { status: 403 }
    );
  }

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON request body' }, { status: 400 });
  }

  let validHfId: string;
  try {
    validHfId = validateVllmRecipeHfId(body?.hfId);
  } catch (err) {
    return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
  }

  let detectedGpu: GpuInfo;
  try {
    detectedGpu = await detectGpuHardware();
  } catch {
    detectedGpu = { vendor: 'CPU', model: 'CPU', count: 0, vramTotalGb: 0, vramFreeGb: 0 };
  }
  const hardwareMapping = mapGpuInfoToVllmRecipeHardware(detectedGpu);

  let effectiveHardware: string;
  try {
    if (!body.hardware || body.hardware === 'auto') {
      effectiveHardware = hardwareMapping.hardware;
    } else {
      effectiveHardware = sanitizeVllmRecipeSlug(String(body.hardware), 'hardware');
    }
  } catch (err) {
    return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
  }

  let strategy: string | undefined;
  let variant: string | undefined;
  let preset: string | undefined;
  let features: string[] | undefined;
  let hub: VllmRecipeHub | undefined;

  try {
    if (body.strategy) strategy = sanitizeVllmRecipeSlug(String(body.strategy), 'strategy');
    if (body.variant) variant = sanitizeVllmRecipeSlug(String(body.variant), 'variant');
    if (body.preset) preset = sanitizeVllmRecipeSlug(String(body.preset), 'preset');
    if (Array.isArray(body.features)) {
      features = body.features.map((f: unknown) => sanitizeVllmRecipeSlug(String(f), 'feature'));
    }
    if (body.hub) {
      if (body.hub !== 'huggingface' && body.hub !== 'modelscope') {
        throw new Error(`Invalid hub "${String(body.hub)}". Expected "huggingface" or "modelscope".`);
      }
      hub = body.hub;
    }
  } catch (err) {
    return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
  }

  try {
    const [metadata, resolved] = await Promise.all([
      fetchVllmRecipeMetadata(validHfId).catch(() => null),
      resolveVllmRecipe(validHfId, {
        hardware: effectiveHardware,
        strategy,
        variant,
        features,
        preset,
        hub,
      }),
    ]);

    let extraArgs: string[] | undefined;
    try {
      extraArgs = validateExtraArgs(body.extraArgs);
    } catch (err) {
      return NextResponse.json({ success: false, error: (err as Error).message }, { status: 400 });
    }

    const recipe = toVllmRecipeConfig(resolved, metadata, {
      applyToCompose: body.applyToCompose !== false,
      extraArgs,
    });

    const parsedPort =
      typeof body.port === 'number' && Number.isInteger(body.port) && body.port >= 1 && body.port <= 65535
        ? body.port
        : 8000;

    const gpuVendor: 'nvidia' | 'amd' | 'cpu' | undefined =
      detectedGpu.vendor === 'NVIDIA'
        ? 'nvidia'
        : detectedGpu.vendor === 'AMD'
          ? 'amd'
          : detectedGpu.vendor === 'CPU'
            ? 'cpu'
            : undefined;

    const offload = normalizeVllmOffloadConfig(body.offload);

    const launchScript = generateVllmRecipeLaunchScript(
      'vllm',
      metadata?.title || validHfId,
      recipe,
      { port: parsedPort, gpuVendor, ...(offload ? { offload } : {}) }
    );
    const composeOverrideYaml = generateVllmRecipeComposeOverrideYaml(recipe, {
      port: parsedPort,
      gpuVendor,
      ...(offload ? { offload } : {}),
    });
    const lmcacheConfigYaml =
      offload && isLmCacheActive(offload)
        ? generateLmCacheConfigYaml(offload, { containerMode: false })
        : undefined;

    return NextResponse.json({
      success: true,
      recipe,
      resolved,
      metadata,
      launchScript,
      composeOverrideYaml,
      ...(lmcacheConfigYaml ? { lmcacheConfigYaml } : {}),
      detectedGpu,
      hardwareMapping,
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: safeApiError(error, 'Failed to resolve vLLM recipe.').message,
      },
      { status: 502 }
    );
  }
}
