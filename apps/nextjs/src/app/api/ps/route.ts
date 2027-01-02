import { NextResponse } from 'next/server';
import { namedKeyAuthorized } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  if (!namedKeyAuthorized(req)) {
    return NextResponse.json({ error: 'Incorrect API key provided.' }, { status: 401 });
  }
  return NextResponse.json({ models: [] });
}
