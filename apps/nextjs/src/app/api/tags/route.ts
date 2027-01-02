import { NextResponse } from 'next/server';
import { GET as modelsGET } from '@/app/api/v1/models/route';
import {
  buildInternalJsonRequest,
  extractUpstreamErrorMessage,
  openAIModelsToOllamaTags,
} from '@/lib/ollama-compat';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const internalReq = buildInternalJsonRequest(req, '/api/v1/models', 'GET');
  const res = await modelsGET(internalReq);
  if (!res.ok) {
    const message = await extractUpstreamErrorMessage(res);
    return NextResponse.json({ error: message }, { status: res.status });
  }
  const json = await res.json();
  return NextResponse.json(openAIModelsToOllamaTags(json));
}
