import { NextResponse } from 'next/server';
import { namedKeyAuthorized } from '@/lib/caller-identity';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (!namedKeyAuthorized(req)) {
    return NextResponse.json({ error: 'Incorrect API key provided.' }, { status: 401 });
  }
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const model = String(body.model || body.name || 'auto');
  return NextResponse.json({
    modelfile: `# Eluvix Router virtual model: ${model}\nFROM ${model}\n`,
    parameters: '',
    template: '',
    details: {
      format: '',
      family: '',
      families: null,
      parameter_size: '',
      quantization_level: '',
    },
    model_info: {},
    capabilities: ['completion', 'tools'],
  });
}
