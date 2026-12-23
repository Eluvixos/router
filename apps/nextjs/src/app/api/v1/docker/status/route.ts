import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import util from 'util';
import {
  DOCKER_SERVICE_CATALOG,
  type DockerServiceCategory,
  getRequiredServicesForConfig
} from '@/lib/docker-catalog';
import { getConfig } from '@/lib/router';
import { resolveCallerIdentity } from '@/lib/caller-identity';
import { safeApiError } from '@/lib/api-error';

const execFileAsync = util.promisify(execFile);

export const dynamic = 'force-dynamic';

export interface ServiceStatus {
  name: string;
  container: string;
  port: number;
  category: DockerServiceCategory;
  composeFile: string;
  description: string;
  requiredByTopology: boolean;
  running: boolean;
  status: 'running' | 'exited' | 'not_created';
  url: string;
}

export async function GET(req: Request) {
  try {
    // L-4: Docker/host state is admin/operator-only. Read-only sessions
    // get 403; unauthenticated callers get 401.
    const caller = await resolveCallerIdentity(req);
    if (!caller.ok) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (caller.role === 'readonly') {
      return NextResponse.json(
        { error: 'Forbidden: read-only users cannot view Docker status' },
        { status: 403 }
      );
    }

    // 1. Check if docker binary exists
    let version = '';
    try {
      const { stdout } = await execFileAsync('docker', ['--version'], { timeout: 3000 });
      version = stdout.trim();
    } catch {
      return NextResponse.json({
        installed: false,
        running: false,
        version: null,
        composeVersion: null,
        services: [],
        message: 'Docker is not installed or not found on PATH.'
      });
    }

    // 2. Check docker compose version
    let composeVersion = '';
    try {
      const { stdout } = await execFileAsync('docker', ['compose', 'version'], { timeout: 3000 });
      composeVersion = stdout.trim();
    } catch {
      composeVersion = 'unavailable';
    }

    // 3. Check if docker daemon is running
    let daemonRunning = false;
    try {
      await execFileAsync('docker', ['info'], { timeout: 4000 });
      daemonRunning = true;
    } catch {
      return NextResponse.json({
        installed: true,
        running: false,
        version,
        composeVersion,
        services: [],
        message: 'Docker CLI is installed, but the Docker daemon is not running.'
      });
    }

    // 4. Query container statuses using centralized catalog
    const activeConfig = getConfig();
    const requiredSet = new Set(getRequiredServicesForConfig(activeConfig));

    let runningContainers: string[] = [];
    let allContainers: string[] = [];

    try {
      const { stdout: psOut } = await execFileAsync('docker', ['ps', '--format', '{{.Names}}'], { timeout: 3000 });
      runningContainers = psOut.split('\n').map(s => s.trim()).filter(Boolean);

      const { stdout: psAllOut } = await execFileAsync('docker', ['ps', '-a', '--format', '{{.Names}}'], { timeout: 3000 });
      allContainers = psAllOut.split('\n').map(s => s.trim()).filter(Boolean);
    } catch (e) {
      console.error('Error inspecting docker containers:', e);
    }

    const services: ServiceStatus[] = DOCKER_SERVICE_CATALOG.map(srv => {
      const isRunning = runningContainers.includes(srv.container);
      const exists = allContainers.includes(srv.container);
      const status = isRunning ? 'running' : exists ? 'exited' : 'not_created';

      return {
        name: srv.name,
        container: srv.container,
        port: srv.port,
        category: srv.category,
        composeFile: srv.composeFile,
        description: srv.description,
        requiredByTopology: requiredSet.has(srv.name),
        running: isRunning,
        status,
        url: `http://localhost:${srv.port}`
      };
    });

    const allRunning = services.every(s => s.running);

    return NextResponse.json({
      installed: true,
      running: daemonRunning,
      dockerAvailable: daemonRunning,
      containers: runningContainers,
      version,
      composeVersion,
      allRunning,
      topologyServices: Array.from(requiredSet),
      services,
      message: allRunning
        ? `All ${services.length} containers are actively running.`
        : `${services.filter(s => s.running).length}/${services.length} containers currently active.`
    });
  } catch (error) {
    const err = error as Error;
    const { message, correlationId } = safeApiError(err, 'Failed to query Docker status');
    return NextResponse.json({
      installed: false,
      running: false,
      error: message,
      correlationId
    }, { status: 500 });
  }
}
