import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import util from 'util';
import path from 'path';
import fs from 'fs';
import { isValidContainerName, isAuthorizedAdminAsync } from '@/lib/api-helpers';
import {
  type DockerServiceCategory,
  getComposeServiceCatalog,
  getComposeServicesForConfig,
  getServicesByCategory,
  isLocalComposeEndpoint
} from '@/lib/docker-catalog';
import { getConfig } from '@/lib/router';
import { safeApiError } from '@/lib/api-error';
import {
  generateLmCacheConfigYaml,
  generateVllmOffloadComposeOverrideYaml,
  generateVllmRecipeComposeOverrideYaml,
  isLmCacheActive,
  normalizeVllmOffloadConfig,
} from '@eluvixos/router-core';
import { generateSglangComposeOverrideYaml } from '@/lib/orchestration/sglang-compose';

const execFileAsync = util.promisify(execFile);

export const dynamic = 'force-dynamic';

function getProjectRoot(): string {
  const current = process.cwd();
  if (fs.existsSync(path.join(current, 'docker-compose.yml'))) {
    return current;
  }
  const parent2 = path.resolve(current, '../..');
  if (fs.existsSync(path.join(parent2, 'docker-compose.yml'))) {
    return parent2;
  }
  return current;
}

export async function POST(req: Request) {
  if (!(await isAuthorizedAdminAsync(req))) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const rootDir = getProjectRoot();
    console.log(`[Docker Up] Executing hardware detection & modular docker compose up in ${rootDir}`);

    let requestedServices: string[] = [];
    let requestedProfile: string | undefined;
    try {
      const body = await req.json();
      if (body && typeof body.profile === 'string') {
        requestedProfile = body.profile.trim().toLowerCase();
      }
      if (body && Array.isArray(body.services)) {
        requestedServices = body.services
          .filter((s: unknown): s is string => typeof s === 'string' && isValidContainerName(s));
      } else if (body && typeof body.service === 'string' && isValidContainerName(body.service)) {
        requestedServices = [body.service];
      }
    } catch {
      // Body empty or not JSON
    }

    const composeServiceSet = new Set(getComposeServiceCatalog().map((s) => s.name));

    if (requestedServices.length === 0 && requestedProfile) {
      if (requestedProfile === 'topology') {
        requestedServices = getComposeServicesForConfig(getConfig());
      } else if (
        requestedProfile === 'core' ||
        requestedProfile === 'inference' ||
        requestedProfile === 'memory' ||
        requestedProfile === 'harnesses'
      ) {
        requestedServices = getServicesByCategory(requestedProfile as DockerServiceCategory);
      } else if (requestedProfile === 'all') {
        requestedServices = getComposeServiceCatalog().map((s) => s.name);
      }
    }

    // Default to all compose-backed services when no specific service or profile is requested
    const targetList = (
      requestedServices.length > 0
        ? requestedServices
        : getComposeServiceCatalog().map((s) => s.name)
    ).filter((s) => composeServiceSet.has(s));

    if (targetList.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No valid Docker Compose services selected.' },
        { status: 400 }
      );
    }

    // Pre-flight: detect GPU acceleration (NVIDIA CUDA / AMD ROCm / CPU)
    const detectScript = path.join(rootDir, 'scripts', 'docker-detect-and-spinup.sh');
    let hardwareInfo: Record<string, unknown> | null = null;
    if (fs.existsSync(detectScript)) {
      try {
        const { stdout: detectOut } = await execFileAsync('bash', [detectScript, 'detect', '--json'], {
          cwd: rootDir,
          timeout: 15000
        });
        try {
          hardwareInfo = JSON.parse(detectOut.trim());
          console.log('[Docker Up] Hardware acceleration configured:', hardwareInfo);
        } catch {
          // non-json output
        }
      } catch (detectErr) {
        console.warn('[Docker Up] Hardware detection non-fatal warning:', detectErr);
      }
    }

    const rawVendor = typeof hardwareInfo?.vendor === 'string' ? hardwareInfo.vendor : undefined;
    const gpuVendor =
      rawVendor === 'nvidia' || rawVendor === 'amd' || rawVendor === 'cpu' ? rawVendor : undefined;
    const rawGpuCount = Number(hardwareInfo?.gpuCount);
    const gpuCount = Number.isInteger(rawGpuCount) && rawGpuCount > 0 ? rawGpuCount : undefined;

    const cfg = getConfig();
    const vllmOverridePath = path.join(rootDir, 'docker', 'runtime-config', 'docker-compose.vllm-recipe.yml');
    const lmcacheConfigPath = path.join(rootDir, 'docker', 'runtime-config', 'lmcache_config.yaml');
    if (targetList.includes('vllm')) {
      try {
        const upstreams = Array.isArray(cfg?.upstreams) ? cfg.upstreams : [];
        const vllmRecipeUpstream = upstreams.find(
          (u: any) => u.type === 'vllm' && u.vllmRecipe?.hfId && u.vllmRecipe?.applyToCompose !== false
        );
        const vllmOffloadUpstream = upstreams.find(
          (u: any) => u.type === 'vllm' && Boolean(normalizeVllmOffloadConfig(u.vllmOffload))
        );
        const parseVllmPort = (ep: unknown): number => {
          if (typeof ep !== 'string' || !ep.trim()) return 8000;
          try {
            const parsedUrl = new URL(ep.includes('://') ? ep : `http://${ep}`);
            return parseInt(parsedUrl.port || '8000', 10) || 8000;
          } catch {
            return 8000;
          }
        };

        if (vllmRecipeUpstream?.vllmRecipe) {
          const offload = normalizeVllmOffloadConfig(vllmRecipeUpstream.vllmOffload);
          const port = parseVllmPort(vllmRecipeUpstream.endpoint);
          const overrideYaml = generateVllmRecipeComposeOverrideYaml(vllmRecipeUpstream.vllmRecipe, {
            port,
            gpuVendor,
            ...(offload ? { offload } : {}),
          });
          fs.mkdirSync(path.dirname(vllmOverridePath), { recursive: true });
          fs.writeFileSync(vllmOverridePath, overrideYaml, { encoding: 'utf-8', mode: 0o644 });
          if (offload && isLmCacheActive(offload)) {
            const lmcYaml = generateLmCacheConfigYaml(offload, { containerMode: true });
            if (lmcYaml) {
              fs.writeFileSync(lmcacheConfigPath, lmcYaml, { encoding: 'utf-8', mode: 0o644 });
            }
          }
        } else if (vllmOffloadUpstream) {
          const offload = normalizeVllmOffloadConfig(vllmOffloadUpstream.vllmOffload)!;
          if (offload.applyToCompose !== false) {
            const port = parseVllmPort(vllmOffloadUpstream.endpoint);
            const model =
              Array.isArray(vllmOffloadUpstream.models) &&
              vllmOffloadUpstream.models[0] &&
              vllmOffloadUpstream.models[0] !== '*'
                ? String(vllmOffloadUpstream.models[0])
                : 'meta-llama/Llama-3.3-70B-Instruct';
            const overrideYaml = generateVllmOffloadComposeOverrideYaml(model, offload, {
              port,
              gpuVendor,
              tensorParallelSize: vllmOffloadUpstream.disaggregation?.tensorParallelSize,
              kvCacheDtype: vllmOffloadUpstream.disaggregation?.kvCacheDtype,
            });
            fs.mkdirSync(path.dirname(vllmOverridePath), { recursive: true });
            fs.writeFileSync(vllmOverridePath, overrideYaml, { encoding: 'utf-8', mode: 0o644 });
          }
          if (isLmCacheActive(offload)) {
            const lmcYaml = generateLmCacheConfigYaml(offload, { containerMode: true });
            if (lmcYaml) {
              fs.mkdirSync(path.dirname(lmcacheConfigPath), { recursive: true });
              fs.writeFileSync(lmcacheConfigPath, lmcYaml, { encoding: 'utf-8', mode: 0o644 });
            }
          }
        }
      } catch (recipeErr) {
        console.warn('[Docker Up] vLLM recipe/offload override sync warning:', recipeErr);
      }
    }

    const sglangOverridePath = path.join(rootDir, 'docker', 'runtime-config', 'docker-compose.sglang.yml');
    if (targetList.includes('sglang')) {
      try {
        const sglangUpstream = (cfg?.upstreams || []).find(
          (u: any) => u.type === 'sglang' && isLocalComposeEndpoint(u.endpoint)
        );
        let port = 30000;
        if (typeof sglangUpstream?.endpoint === 'string' && sglangUpstream.endpoint.trim()) {
          try {
            const parsedUrl = new URL(
              sglangUpstream.endpoint.includes('://') ? sglangUpstream.endpoint : `http://${sglangUpstream.endpoint}`
            );
            if (parsedUrl.port) port = parseInt(parsedUrl.port, 10) || 30000;
          } catch {}
        }
        const sglangOverride = generateSglangComposeOverrideYaml(sglangUpstream || { models: [] }, {
          port,
          gpuVendor,
          gpuCount,
        });
        fs.mkdirSync(path.dirname(sglangOverridePath), { recursive: true });
        fs.writeFileSync(sglangOverridePath, sglangOverride.yaml, { encoding: 'utf-8', mode: 0o644 });
      } catch (sglangErr) {
        console.warn('[Docker Up] SGLang override sync warning:', sglangErr);
      }
    }

    const useVllmOverride = fs.existsSync(vllmOverridePath);
    const useSglangOverride = fs.existsSync(sglangOverridePath);
    const composeBaseArgs = ['compose'];
    if (useVllmOverride || useSglangOverride) {
      composeBaseArgs.push('-f', 'docker-compose.yml');
      const hostOverride = path.join(rootDir, 'docker-compose.override.yml');
      if (fs.existsSync(hostOverride)) {
        composeBaseArgs.push('-f', hostOverride);
      }
      if (useVllmOverride) composeBaseArgs.push('-f', vllmOverridePath);
      if (useSglangOverride) composeBaseArgs.push('-f', sglangOverridePath);
    }

    const deployTimeoutMs = targetList.some((s) => s === 'sglang' || s === 'ollama' || s === 'vllm')
      ? 600000
      : 180000;

    const { stdout, stderr } = await execFileAsync(
      'docker',
      [...composeBaseArgs, '--profile', 'all', 'up', '-d', '--build', ...targetList],
      {
        cwd: rootDir,
        timeout: deployTimeoutMs
      }
    );

    return NextResponse.json({
      success: true,
      message: `Containers (${targetList.join(', ')}) spin-up initiated.`,
      services: targetList,
      profile: requestedProfile || (requestedServices.length > 0 ? 'custom' : 'all'),
      hardware: hardwareInfo,
      stdout: stdout.trim(),
      stderr: stderr.trim()
    });
  } catch (error) {
    const err = error as Error;
    const { message, correlationId } = safeApiError(err, 'Failed to start Docker services');
    return NextResponse.json({
      success: false,
      error: message,
      correlationId
    }, { status: 500 });
  }
}
