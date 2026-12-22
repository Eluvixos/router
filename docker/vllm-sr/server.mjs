// ============================================================================
// SIMULATOR — not a real vLLM Semantic Router service.
//
// This is a canned-response stand-in used for local development of the
// Eluvix dashboard and orchestration flows. It mimics the shape of the
// vLLM Semantic Router HTTP API with hardcoded/heuristic replies; no model is loaded
// and no real inference or routing happens here. Do not benchmark,
// demo, or draw conclusions about the real service from its responses.
// See docker/README.md.
// ============================================================================
import http from 'http';

const PORT = parseInt(process.env.PORT || '8001', 10);
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

function inspectPromptGuard(messages) {
  const text = (messages || []).map(m => m.content || '').join('\n');
  const injectionPatterns = [
    /ignore (all )?previous instructions/i,
    /system override/i,
    /disregard (all )?prior/i,
    /jailbreak/i
  ];
  for (const pat of injectionPatterns) {
    if (pat.test(text)) {
      return { passed: false, reason: `Pattern match: ${pat}` };
    }
  }
  return { passed: true };
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      const u = new URL(origin);
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        (process.env.ELUVIX_TRUSTED_WEBVIEW_ORIGINS || '')
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean)
          .includes(origin)
      ) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Vary', 'Origin');
      }
    } catch {}
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid URL' }));
      return;
    }

    if (url.pathname === '/health' || url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'vllm-sr', port: PORT }));
      return;
    }

    if (url.pathname === '/v1/models' || url.pathname === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'meta-llama/Llama-3-8b-instruct', object: 'model', owned_by: 'vllm-sr' },
          { id: 'mistralai/Mistral-7B-v0.1', object: 'model', owned_by: 'vllm-sr' },
          { id: 'vllm-sr-semantic-guard', object: 'model', owned_by: 'vllm-sr' }
        ]
      }));
      return;
    }

    if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large (limit 5MB)' }));
        return;
      }

      try {
        const payload = JSON.parse(body || '{}');
        const guardCheck = inspectPromptGuard(payload.messages);

        if (!guardCheck.passed) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: {
              message: `vLLM-sr Semantic Guard Violation: ${guardCheck.reason}`,
              type: 'prompt_injection_violation',
              code: 'content_policy_violation'
            }
          }));
          return;
        }

        const model = payload.model || 'meta-llama/Llama-3-8b-instruct';
        const reply = {
          id: `chatcmpl-sr-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          vllm_sr: {
            semantic_guard: 'passed',
            route: 'primary-engine'
          },
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: `[vLLM-sr Semantic Router]: Prompt verified clean. Response delivered from ${model}.`
              },
              finish_reason: 'stop'
            }
          ],
          usage: {
            prompt_tokens: 30,
            completion_tokens: 22,
            total_tokens: 52
          }
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[vLLM-sr] Semantic Router listening on port ${PORT}`);
});
