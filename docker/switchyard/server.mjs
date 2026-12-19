// ============================================================================
// SIMULATOR — not a real Switchyard service.
//
// This is a canned-response stand-in used for local development of the
// Eluvix dashboard and orchestration flows. It mimics the shape of the
// Switchyard HTTP API with hardcoded/heuristic replies; no model is loaded
// and no real inference or routing happens here. Do not benchmark,
// demo, or draw conclusions about the real service from its responses.
// See docker/README.md.
// ============================================================================
import http from 'http';
import fs from 'fs';
import crypto from 'node:crypto';

const PORT = parseInt(process.env.PORT || '8080', 10);
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB
const CONFIG_PATH = process.env.ELUVIX_CONFIG_PATH || '/config/eluvix.json';

// Constant-time token comparison (audit L-23): plain !== leaks the token
// through timing, and must never be called with different-length inputs
// (timingSafeEqual throws on length mismatch).
function tokensEqual(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function estimateComplexity(messages) {
  if (!messages || messages.length === 0) return { score: 1, label: 'simple' };
  const text = messages.map(m => m.content || '').join('\n');
  const hasCode = /```/g.test(text);
  const hasStructured = /(\{|\[)\s*"[^"]+"\s*:/g.test(text);
  const hasComplexTerms = /\b(architecture|refactor|benchmark|root cause|diagnose|formal verification|complexity|quantum|theorem|optimization)\b/i.test(text);

  if (hasComplexTerms || (hasCode && text.length > 2000)) return { score: 4, label: 'frontier' };
  if (hasCode || hasStructured || text.length > 1000) return { score: 3, label: 'heavy' };
  if (text.length > 200) return { score: 2, label: 'moderate' };
  return { score: 1, label: 'simple' };
}

let activeSwConfig = {
  strategy: 'cost-complexity',
  upstreams: []
};
let lastConfigMtimeMs = 0;

function syncMountedConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return;
    const stat = fs.statSync(CONFIG_PATH);
    if (stat.mtimeMs === lastConfigMtimeMs) return;
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      activeSwConfig = {
        strategy: parsed.strategy || activeSwConfig.strategy || 'cost-complexity',
        ...parsed
      };
      lastConfigMtimeMs = stat.mtimeMs;
    }
  } catch (err) {
    console.warn(`[Switchyard] Could not reload mounted config at ${CONFIG_PATH}:`, err?.message || err);
  }
}

syncMountedConfig();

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
    // CORS restricted to local origins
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

    if (url.pathname === '/' || url.pathname === '/health' || url.pathname === '/healthz') {
      syncMountedConfig();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'switchyard',
        port: PORT,
        configLoaded: lastConfigMtimeMs > 0,
        strategy: activeSwConfig.strategy || 'cost-complexity',
        upstreamCount: Array.isArray(activeSwConfig.upstreams) ? activeSwConfig.upstreams.length : 0
      }));
      return;
    }

    syncMountedConfig();

    if (url.pathname === '/v1/config' || url.pathname === '/config') {
      // The config endpoint mutates live routing state, so it is never served
      // open: a token must be configured AND presented, on GET as well as POST.
      // With no token configured the endpoint refuses outright (fail closed)
      // instead of serving the config to anyone who reaches the port — the
      // previous behavior, which left it open in dev compose and Helm where
      // no token was ever set. Set SWITCHYARD_AUTH_TOKEN in the environment
      // (compose/Helm wire it through; see docker/compose/core.yml and
      // helm/eluvix/values.yaml) to enable this endpoint.
      // SWITCHYARD_AUTH_TOKEN only (audit L-23): the old ADMIN_PASSWORD
      // fallback let the admin password double as the routing-config
      // token. Set SWITCHYARD_AUTH_TOKEN; without it the endpoint stays
      // 503 (fail closed, as before).
      const expectedToken = process.env.SWITCHYARD_AUTH_TOKEN;
      if (!expectedToken) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Config endpoint disabled: no SWITCHYARD_AUTH_TOKEN configured' }));
        return;
      }
      const authHeader = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!tokensEqual(authHeader, expectedToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing auth token' }));
        return;
      }

      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(activeSwConfig));
        return;
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = await readBody(req);
        } catch {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Payload too large (limit 5MB)' }));
          return;
        }
        try {
          const parsed = JSON.parse(body || '{}');
          activeSwConfig = { ...activeSwConfig, ...parsed };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, config: activeSwConfig }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
    }

    if (url.pathname === '/v1/models' || url.pathname === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'switchyard-auto', object: 'model', owned_by: 'switchyard', tier: 'tier-1' },
          { id: 'deepseek-ai/deepseek-coder-6.7b', object: 'model', owned_by: 'switchyard', tier: 'tier-2' },
          { id: 'codellama/CodeLlama-7b-hf', object: 'model', owned_by: 'switchyard', tier: 'tier-2' }
        ]
      }));
      return;
    }

    if (url.pathname === '/v1/tiers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tiers: [
          { id: 'tier-1', name: 'Lemonade / Local Fast', costPer1k: 0.0, maxComplexity: 2 },
          { id: 'tier-2', name: 'Ollama / Local Reasoning', costPer1k: 0.0, maxComplexity: 3 },
          { id: 'tier-3', name: 'Antigravity / Codex', costPer1k: 0.001, maxComplexity: 4 },
          { id: 'tier-4', name: 'Claude Code / Frontier', costPer1k: 0.003, maxComplexity: 4 }
        ],
        defaultStrategy: 'lowest-cost'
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
        const complexity = estimateComplexity(payload.messages || []);
        const requestedModel = payload.model || 'switchyard-auto';

        let selectedTier = 'tier-1';
        if (complexity.score >= 4) selectedTier = 'tier-4';
        else if (complexity.score >= 3) selectedTier = 'tier-3';
        else if (complexity.score >= 2) selectedTier = 'tier-2';

        const reply = {
          id: `chatcmpl-sw-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: requestedModel,
          switchyard: {
            strategy: 'cost-complexity',
            dispatchedTier: selectedTier,
            complexityScore: complexity.score,
            complexityLabel: complexity.label
          },
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: `[Switchyard Balancer - Dispatched via ${selectedTier} (Complexity ${complexity.score}/${complexity.label})]: Processing completed for model ${requestedModel}.`
              },
              finish_reason: 'stop'
            }
          ],
          usage: {
            prompt_tokens: 42,
            completion_tokens: 28,
            total_tokens: 70
          }
        };

        if (payload.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive'
          });
          const id = `chatcmpl-sw-${Date.now()}`;
          const created = Math.floor(Date.now() / 1000);
          const chunkRole = {
            id,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
          };
          res.write(`data: ${JSON.stringify(chunkRole)}\n\n`);

          const chunkContent = {
            id,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [{ index: 0, delta: { content: reply.choices[0].message.content }, finish_reason: null }]
          };
          res.write(`data: ${JSON.stringify(chunkContent)}\n\n`);

          const chunkStop = {
            id,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: reply.usage
          };
          res.write(`data: ${JSON.stringify(chunkStop)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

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
  console.log(`[Switchyard] Balancer listening on port ${PORT}`);
});
