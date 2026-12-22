import { NextResponse } from 'next/server';
import { safeApiError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';

import { evaluateMathExpression, fetchWithPinnedDns, SsrfBlockedError } from '@/lib/api-helpers';
import { namedKeyAuthorized } from '@/lib/caller-identity';

export async function POST(req: Request) {
  // Middleware passes elx_-shaped tokens through for in-handler
  // verification; verify the key here (like the models route) so a forged
  // elx_ token cannot use web_scraper as a public-web fetch proxy.
  // Admin-bearer and session callers pass: namedKeyAuthorized only rejects
  // an elx_ token that does not resolve against keys.json.
  if (!namedKeyAuthorized(req)) {
    return NextResponse.json(
      { success: false, error: 'Incorrect API key provided' },
      { status: 401 }
    );
  }
  try {
    const body = await req.json();
    
    if (body.action === 'list') {
      return NextResponse.json({
        success: true,
        tools: [
          {
            name: "web_scraper",
            description: "Fetches and extracts raw text from a given URL.",
            schema: {
              url: "string (Required. The absolute URL to scrape)"
            }
          },
          {
            name: "calculator",
            description: "Evaluates basic mathematical expressions.",
            schema: {
              expression: "string (Required. Math expression e.g. '2 + 2 * 4')"
            }
          }
        ]
      });
    }

    if (body.action === 'execute') {
      const { tool, params } = body;

      if (!params || typeof params !== 'object') {
        return NextResponse.json({ success: false, error: "Missing or invalid tool parameters" }, { status: 400 });
      }
      
      if (tool === 'calculator') {
        if (typeof params.expression !== 'string' || !params.expression.trim()) {
          return NextResponse.json({ success: false, error: "expression string parameter is required" }, { status: 400 });
        }
        try {
          const result = evaluateMathExpression(params.expression);
          return NextResponse.json({ success: true, result });
        } catch (evalErr: any) {
          return NextResponse.json({ success: false, error: evalErr.message }, { status: 400 });
        }
      }

      if (tool === 'web_scraper') {
        if (typeof params.url !== 'string' || !params.url.trim()) {
          return NextResponse.json({ success: false, error: "url string parameter is required" }, { status: 400 });
        }

        let currentUrl: URL;
        try {
          currentUrl = new URL(params.url);
        } catch {
          return NextResponse.json({ success: false, error: "Invalid URL provided" }, { status: 400 });
        }

        if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
          return NextResponse.json({ success: false, error: "Only http and https protocols are supported" }, { status: 400 });
        }

        let hops = 0;
        let res: Response | null = null;

        while (hops < 5) {
          // One pinned fetch per hop: the hostname is resolved exactly once
          // and the connection can only go to a validated address, so a DNS
          // answer that flips between the check and the fetch (TTL-0
          // rebinding, hunt-2 suspect S-C3) cannot steer the request to a
          // loopback/metadata address. Blocked targets surface as 403.
          try {
            res = await fetchWithPinnedDns(currentUrl.toString(), {
              signal: AbortSignal.timeout(8000),
              headers: {
                'User-Agent': 'Eluvix-Scraper/1.0'
              },
            });
          } catch (fetchErr: any) {
            if (fetchErr instanceof SsrfBlockedError) {
              return NextResponse.json({ success: false, error: "Access to private, loopback, or metadata addresses is blocked" }, { status: 403 });
            }
            return NextResponse.json({ success: false, error: `Failed to scrape URL: ${fetchErr.message}` }, { status: 502 });
          }

          if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers.get('location');
            if (!loc) {
              return NextResponse.json({ success: false, error: "Redirect header missing location" }, { status: 502 });
            }
            try {
              currentUrl = new URL(loc, currentUrl);
            } catch {
              return NextResponse.json({ success: false, error: "Invalid redirect URL" }, { status: 502 });
            }
            if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
              return NextResponse.json({ success: false, error: "Only http and https protocols are supported" }, { status: 400 });
            }
            hops++;
            continue;
          }
          break;
        }

        if (!res) {
          return NextResponse.json({ success: false, error: "Failed to scrape URL: No response" }, { status: 502 });
        }

        if (!res.ok) {
          return NextResponse.json({ success: false, error: `Upstream web server returned status ${res.status}` }, { status: 502 });
        }

        try {
          const html = await res.text();
          const cleanHtml = html
            .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
            .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ');
          const text = cleanHtml.replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ').trim().substring(0, 5000);
          return NextResponse.json({ success: true, result: text });
        } catch (fetchErr: any) {
          return NextResponse.json({ success: false, error: `Failed to scrape URL: ${fetchErr.message}` }, { status: 502 });
        }
      }

      return NextResponse.json({ success: false, error: "Unknown tool" }, { status: 404 });
    }

    return NextResponse.json({ success: false, error: "Unknown action" }, { status: 400 });

  } catch (err: any) {
    const { message, correlationId } = safeApiError(err, 'Internal server error');
    return NextResponse.json({ success: false, error: message, correlationId }, { status: 500 });
  }
}
