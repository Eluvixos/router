import vm from 'node:vm';
import { validateUpstreamHttpEndpoint } from '../ssrf-guard.js';
import { fetchWithSafeRedirects, readCappedJson, readCappedText } from '../fetch-policy.js';

export interface SandboxConfig {
  enabled?: boolean;
  runtime?: 'docker-local' | 'daytona' | 'e2b';
  endpoint?: string;
  image?: string;
  networkPolicy?: 'none' | 'local-only' | 'bridge';
  allowNetwork?: boolean;
  timeoutSec?: number;
  /**
   * Bearer token for the sidecar's token gate (`SANDBOX_AUTH_TOKEN` /
   * `EXPECTED_INTERNAL_TOKEN` on the server). Sent as
   * `Authorization: Bearer <token>` when set.
   */
  authToken?: string;
  /**
   * When true, refuse to call the sidecar at all unless `authToken` is
   * configured. The sidecar itself fails closed when its token is unset
   * (H1 server side); this is the client-side half of that contract.
   */
  requireAuth?: boolean;
  /**
   * Browser-safe proxy path (H1 token distribution): the dashboard
   * calls POST /api/v1/sandbox/execute (admin/operator auth) and the
   * server forwards with the sidecar token, which never reaches the
   * browser or any layout/config export.
   */
  proxyEndpoint?: string;
  memoryLimitMb?: number;
  cpuCores?: number;
}

export interface SandboxExecutionResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
  result?: string;
  durationMs: number;
  runtimeUsed: string;
}

export async function executeInSandbox(
  code: string,
  config?: SandboxConfig,
  signal?: AbortSignal
): Promise<SandboxExecutionResult> {
  const start = Date.now();
  const timeoutMs = Math.min(60000, Math.max(500, (config?.timeoutSec ?? 15) * 1000));
  const endpoint = (config?.endpoint || 'http://localhost:3986').replace(/\/+$/, '');
  const runtime = config?.runtime || 'docker-local';

  // Execute in isolated container/remote sandbox sidecar
  if (config?.enabled === false) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Sandbox execution is disabled by configuration',
      durationMs: 0,
      runtimeUsed: 'disabled'
    };
  }

  // L3 (client side of H1): validate the sidecar endpoint before POSTing
  // arbitrary agent code to it. The DNS-aware guard refuses
  // cloud-metadata / link-local / 0.0.0.0 targets (including DNS names
  // resolving to one); loopback/LAN stay permitted because the default
  // sidecar is `http://localhost:3986`.
  const endpointCheck = await validateUpstreamHttpEndpoint(endpoint, {
    allowLoopbackAndLan: true,
  });
  if (!endpointCheck.ok) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Sandbox endpoint rejected by the SSRF guard: ${endpointCheck.reason || 'blocked SSRF or cloud metadata target'}`,
      durationMs: Date.now() - start,
      runtimeUsed: `${runtime}-sidecar`
    };
  }

  // Fail closed when the deployment requires sidecar auth but no token
  // was configured for this call.
  if (config?.requireAuth && !config?.authToken) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Sandbox execution requires an auth token (requireAuth is set but no authToken was configured)',
      durationMs: Date.now() - start,
      runtimeUsed: `${runtime}-sidecar`
    };
  }

  // Remote or sidecar sandbox execution (docker-local, daytona, e2b)
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config?.authToken) {
      headers['Authorization'] = `Bearer ${config.authToken}`;
    }
    // Enforce the timeout client-side too: `timeoutMs` was previously
    // only sent in the request body (the server enforces it), so a
    // hung/unresponsive sidecar hung the caller as well.
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetchWithSafeRedirects(`${endpoint}/v1/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        code,
        runtime,
        image: config?.image || 'node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498',
        networkPolicy: config?.allowNetwork ? (config?.networkPolicy || 'bridge') : (config?.networkPolicy || 'none'),
        allowNetwork: config?.allowNetwork ?? false,
        timeoutMs,
        memoryLimitMb: config?.memoryLimitMb ?? 512,
        cpuCores: config?.cpuCores ?? 1
      }),
      signal: combinedSignal
    });
    if (res.ok) {
      const data: any = await readCappedJson(res);
      return {
        exitCode: typeof data.exitCode === 'number' ? data.exitCode : 0,
        stdout: String(data.stdout || ''),
        stderr: data.stderr ? String(data.stderr) : undefined,
        result: data.result !== undefined ? String(data.result) : undefined,
        durationMs: typeof data.durationMs === 'number' ? data.durationMs : Date.now() - start,
        runtimeUsed: `${runtime}-sidecar`
      };
    }
    const errText = await readCappedText(res, 65536).catch(() => res.statusText);
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Sandbox container execution failed (HTTP ${res.status}): ${errText}`,
      durationMs: Date.now() - start,
      runtimeUsed: `${runtime}-sidecar`
    };
  } catch (err: any) {
    // Fail-closed: Never silently fall open to in-process host VM execution for container runtimes
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Sandbox sidecar unavailable at ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - start,
      runtimeUsed: `${runtime}-sidecar`
    };
  }
}
