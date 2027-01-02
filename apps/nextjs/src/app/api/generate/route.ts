import { NextResponse } from 'next/server';
import { POST as chatPOST } from '@/app/api/v1/chat/completions/route';
import {
  buildInternalJsonRequest,
  extractUpstreamErrorMessage,
  ollamaGenerateToOpenAI,
  openAIResponseToOllama,
  sseToOllamaNdjsonStream,
  type OllamaGenerateRequest,
} from '@/lib/ollama-compat';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const startTimeNs = process.hrtime.bigint();
  let ollamaReq: OllamaGenerateRequest;
  try {
    ollamaReq = (await req.json()) as OllamaGenerateRequest;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }
  const openaiBody = ollamaGenerateToOpenAI(ollamaReq);
  const stream = openaiBody.stream !== false;
  const fallbackModel = String(openaiBody.model || 'auto');

  const internalReq = buildInternalJsonRequest(req, '/api/v1/chat/completions', 'POST', openaiBody);
  const res = await chatPOST(internalReq);
  if (!res.ok) {
    const message = await extractUpstreamErrorMessage(res);
    return NextResponse.json({ error: message }, { status: res.status });
  }

  if (stream && res.body) {
    const ndjson = sseToOllamaNdjsonStream(res.body, 'generate', startTimeNs, fallbackModel);
    return new Response(ndjson, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      },
    });
  }

  const json = await res.json();
  const elapsedNs = Number(process.hrtime.bigint() - startTimeNs);
  return NextResponse.json(openAIResponseToOllama(json, 'generate', elapsedNs, fallbackModel));
}
