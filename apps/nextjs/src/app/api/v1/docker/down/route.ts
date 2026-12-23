import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';
import { execFile } from 'child_process';
import util from 'util';
import path from 'path';
import fs from 'fs';
import { isValidContainerName, isAuthorizedAdminAsync } from '@/lib/api-helpers';
import {
  type DockerServiceCategory,
  getServicesByCategory
} from '@/lib/docker-catalog';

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

    let requestedServices: string[] = [];
    let requestedProfile: string | undefined;
    let hadServiceField = false;
    try {
      const body = await req.json();
      if (body && typeof body.profile === 'string') {
        requestedProfile = body.profile.trim().toLowerCase();
      }
      if (body && Array.isArray(body.services)) {
        hadServiceField = true;
        requestedServices = body.services
          .filter((s: unknown): s is string => typeof s === 'string' && isValidContainerName(s));
      } else if (body && typeof body.service === 'string') {
        hadServiceField = true;
        if (isValidContainerName(body.service)) {
          requestedServices = [body.service];
        }
      }
    } catch {
      // Body empty or not JSON
    }

    if (hadServiceField && requestedServices.length === 0) {
      return NextResponse.json(
        { error: 'Invalid or unsupported service requested' },
        { status: 400 }
      );
    }

    if (
      requestedServices.length === 0 &&
      requestedProfile &&
      (requestedProfile === 'core' ||
        requestedProfile === 'inference' ||
        requestedProfile === 'memory' ||
        requestedProfile === 'harnesses')
    ) {
      requestedServices = getServicesByCategory(requestedProfile as DockerServiceCategory);
    }

    const args = requestedServices.length > 0
      ? ['compose', '--profile', 'all', 'stop', ...requestedServices]
      : ['compose', '--profile', 'all', 'down'];

    console.log(`[Docker Down] Executing "docker ${args.join(' ')}" in ${rootDir}`);

    const { stdout, stderr } = await execFileAsync('docker', args, {
      cwd: rootDir,
      timeout: 60000
    });

    return NextResponse.json({
      success: true,
      message: requestedServices.length > 0
        ? `Containers (${requestedServices.join(', ')}) stopped successfully.`
        : 'All containers stopped successfully.',
      services: requestedServices.length > 0 ? requestedServices : 'all',
      stdout: stdout.trim(),
      stderr: stderr.trim()
    });
  } catch (error) {
    const err = error as Error;
    console.error('[Docker Down Error]', err);
    const { message, correlationId } = safeApiError(err, 'Failed to stop Docker services');
    return NextResponse.json({
      success: false,
      error: message,
      correlationId
    }, { status: 500 });
  }
}
