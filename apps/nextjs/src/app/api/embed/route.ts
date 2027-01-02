import { NextResponse } from 'next/server';
import { POST as embeddingsPOST } from '@/app/api/v1/embeddings/route';
import {
  buildInternalJsonRequest,
  extractUpstreamErrorMessage,
  openAIEmbeddingsToOllama,
} from '@/lib/ollama-compat';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  let body: { model?: string; input?: string | string[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }
  const model = body.model || 'auto';
  const input = body.input ?? '';
  const internalReq = buildInternalJsonRequest(req, '/api/v1/embeddings', 'POST', {
    model,
    input,
  });
  const res = await embeddingsPOST(internalReq);
  if (!res.ok) {
    const message = await extractUpstreamErrorMessage(res);
    return NextResponse.json({ error: message }, { status: res.status });
  }
  const json = await res.json();
  return NextResponse.json(openAIEmbeddingsToOllama(json, false, model));
}
