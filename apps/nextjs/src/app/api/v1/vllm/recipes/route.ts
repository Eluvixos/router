import { NextResponse } from 'next/server';
import {
  detectGpuHardware,
  type GpuInfo,
  fetchVllmRecipeCatalog,
  fetchVllmRecipeMetadata,
  fetchVllmRecipeTaxonomy,
  mapGpuInfoToVllmRecipeHardware,
  searchVllmRecipeCatalog,
  validateVllmRecipeHfId,
} from '@eluvixos/router-core';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

// Audit L22: every GET can trigger outbound catalog/metadata fetches
// (and GPU probing), so cap per-caller rate in-process. 60/min is far
// above UI browsing and far below fetch-amplification abuse.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 60;
const rateBuckets = new Map<string, number[]>();

function rateLimited(userId: string): boolean {
  const now = Date.now();
  const hits = (rateBuckets.get(userId) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  rateBuckets.set(userId, hits);
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets) {
      if (v.every((t) => now - t >= RATE_WINDOW_MS)) rateBuckets.delete(k);
    }
  }
  return hits.length > RATE_MAX;
}

export async function GET(req: Request) {
  const caller = await resolveCallerIdentity(req);
  if (!caller.ok) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  if (rateLimited(caller.userId)) {
    return NextResponse.json({ success: false, error: 'Too many requests' }, { status: 429 });
  }
  // Hardware details (GPU model/VRAM) are host disclosure: only
  // admin/operator callers get them, whatever the query asks for.
  const maySeeHardware = caller.role === 'admin' || caller.role === 'operator';

  try {
    const url = new URL(req.url);
    const hfIdParam = url.searchParams.get('hfId');

    if (hfIdParam && hfIdParam.trim()) {
      let validHfId: string;
      try {
        validHfId = validateVllmRecipeHfId(hfIdParam);
      } catch (err) {
        // L-9 allowlist: this is a safe validation message (static text
        // plus the caller-supplied hfId), not an internal error.
        return NextResponse.json(
          { success: false, error: (err as Error).message },
          { status: 400 }
        );
      }

      const includeHardware = maySeeHardware && url.searchParams.get('includeHardware') !== '0';
      let detectedGpu: GpuInfo | null = null;
      let recommendedHardware = null;
      if (includeHardware) {
        try {
          detectedGpu = await detectGpuHardware();
        } catch {
          detectedGpu = { vendor: 'CPU', model: 'CPU', count: 0, vramTotalGb: 0, vramFreeGb: 0 };
        }
        recommendedHardware = mapGpuInfoToVllmRecipeHardware(detectedGpu);
      }

      const metadata = await fetchVllmRecipeMetadata(validHfId);
      return NextResponse.json({
        success: true,
        recipe: metadata,
        ...(includeHardware ? { detectedGpu, recommendedHardware } : {}),
      });
    }

    const q = url.searchParams.get('q') || undefined;
    const provider = url.searchParams.get('provider') || undefined;
    const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 50;
    const includeTaxonomy = url.searchParams.get('includeTaxonomy') === '1';

    const catalog = await fetchVllmRecipeCatalog();
    const providers = Array.from(
      new Set(catalog.map((e) => e.provider).filter(Boolean))
    ).sort((a, b) => a.localeCompare(b));

    const allMatches = searchVllmRecipeCatalog(catalog, q, provider, catalog.length || 500);
    const models = allMatches.slice(0, limit);

    let taxonomy: Awaited<ReturnType<typeof fetchVllmRecipeTaxonomy>> | undefined;
    let detectedGpu: GpuInfo | undefined = undefined;
    let recommendedHardware = undefined;

    if (includeTaxonomy) {
      taxonomy = await fetchVllmRecipeTaxonomy();
      if (!maySeeHardware) {
        return NextResponse.json({
          success: true,
          total: catalog.length,
          filteredTotal: allMatches.length,
          models,
          providers,
          taxonomy,
        });
      }
      try {
        detectedGpu = await detectGpuHardware();
      } catch {
        detectedGpu = { vendor: 'CPU', model: 'CPU', count: 0, vramTotalGb: 0, vramFreeGb: 0 };
      }
      recommendedHardware = mapGpuInfoToVllmRecipeHardware(detectedGpu);
    }

    return NextResponse.json({
      success: true,
      total: catalog.length,
      filteredTotal: allMatches.length,
      models,
      providers,
      ...(taxonomy ? { taxonomy } : {}),
      ...(detectedGpu ? { detectedGpu, recommendedHardware } : {}),
    });
  } catch (error) {
    const { message, correlationId } = safeApiError(error, 'Failed to fetch vLLM recipes catalog.');
    return NextResponse.json(
      {
        success: false,
        error: message,
        correlationId,
      },
      { status: 502 }
    );
  }
}
