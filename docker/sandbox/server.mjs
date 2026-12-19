import http from 'node:http';
import vm from 'node:vm';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 3986);
const MAX_SIZE = 2 * 1024 * 1024; // 2 MB limit
const EXPECTED_INTERNAL_TOKEN = process.env.SANDBOX_AUTH_TOKEN;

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

// Fail closed (audit H1): without SANDBOX_AUTH_TOKEN, /v1/execute is
// DISABLED and answers 503 — it is never served open. /health stays open
// (no token) so compose healthchecks keep passing. The dashboard editor
// reaches this sidecar only through the Next.js server-side proxy
// (POST /api/v1/sandbox/execute, admin/operator-authenticated), which
// holds SANDBOX_AUTH_TOKEN server-side; the token never reaches the
// browser, layout, or config exports. The operator must set
// SANDBOX_AUTH_TOKEN (compose enforces this too — see
// docker/compose/harnesses.yml).
if (!EXPECTED_INTERNAL_TOKEN) {
  console.error('[Eluvix Sandbox Sidecar] SANDBOX_AUTH_TOKEN is not set — /v1/execute is DISABLED (fail closed). Set SANDBOX_AUTH_TOKEN in the environment to enable code execution.');
}

function isLocalOrigin(origin) {
  try {
    const u = new URL(origin);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      (process.env.ELUVIX_TRUSTED_WEBVIEW_ORIGINS || '')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean)
        .includes(origin)
    );
  } catch {
    return false;
  }
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_SIZE) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const pathname = (req.url || '/').split('?')[0];

  // Health is answered BEFORE every gate, and reveals nothing sensitive.
  // The token check below used to run first, so the day an operator set
  // SANDBOX_AUTH_TOKEN, the compose/Dockerfile healthchecks (which send
  // no token) reported the container permanently unhealthy.
  if (req.method === 'GET' && pathname === '/health') {
    res.end(JSON.stringify({ status: 'ok', service: 'eluvix-sandbox', runtime: 'node-vm' }));
    return;
  }

  // Defense-in-depth only — NOT authentication. A client controls its own
  // Host header and can simply omit Origin, so neither check proves the
  // caller is internal. The only real gate is the token below.
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', 'sandbox', 'eluvix-sandbox']);
  if (!allowedHosts.has(host) && !host.endsWith('.internal')) {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: 'Forbidden host: sandbox is restricted to internal callers' }));
    return;
  }

  const origin = req.headers.origin;
  // No Origin: null exemption (audit H1): a missing Origin proves
  // nothing, and an explicit `Origin: null` (e.g. a sandboxed iframe or a
  // preflight-free simple request) is untrusted, not local.
  if (origin && !isLocalOrigin(origin)) {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: 'External cross-origin requests forbidden' }));
    return;
  }

  if (req.method === 'POST' && pathname === '/v1/execute') {
    // The real gate for code execution (audit H1): a token must be
    // configured AND presented (Bearer token or x-sandbox-token).
    // With no token configured the endpoint refuses outright (503,
    // fail closed) instead of serving code execution to anyone who
    // reaches the port. Wire the token through compose
    // (docker/compose/harnesses.yml passes SANDBOX_AUTH_TOKEN through
    // from the host environment).
    if (!EXPECTED_INTERNAL_TOKEN) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: 'Code execution disabled: no SANDBOX_AUTH_TOKEN configured' }));
      return;
    }
    const authHeader = req.headers.authorization || '';
    const token = req.headers['x-sandbox-token'] ||
      (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null);
    if (!token || !tokensEqual(token, EXPECTED_INTERNAL_TOKEN)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized: invalid sandbox internal token' }));
      return;
    }
    // Simple-request / CSRF guard (audit H1): a malicious website can
    // fire a preflight-free text/plain POST at localhost. Only accept
    // real JSON requests.
    const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      res.statusCode = 415;
      res.end(JSON.stringify({ error: 'Unsupported Media Type: /v1/execute requires Content-Type: application/json' }));
      return;
    }
    let body;
    try {
      body = await parseBody(req);
    } catch {
      res.statusCode = 413;
      res.end(JSON.stringify({ exitCode: 1, stderr: 'Payload too large (limit 2MB)' }));
      return;
    }
    const code = String(body.code || '');
    const timeoutMs = Math.min(30000, Math.max(500, Number(body.timeoutMs || 5000)));
    const start = Date.now();
    try {
      // Realm-local only (audit H1): the context's own Math/JSON/Date/
      // String are created by node:vm for this realm. NEVER assign
      // host-realm intrinsics (Math/JSON/Date/Function/...) into the
      // context — a host object lets guest code reach host
      // Function/process/require/fs via e.g.
      // Math.constructor.constructor("return process")(). console/logs
      // are defined inside the realm, so the guest can only touch
      // realm-local functions; logs are serialized inside the realm
      // (see below).
      // NOTE: node:vm is still NOT a security boundary even with host
      // intrinsics removed — a vm escape is a known residual. A real
      // boundary (isolated-vm, worker_threads with no host intrinsics,
      // or a microVM/gVisor-style sandbox) is follow-up work; do not
      // treat this service as untrusted-code-safe.
      const context = vm.createContext(Object.create(null));
      vm.runInContext(`
        this.logs = [];
        this.console = {
          log: (...args) => { this.logs.push(args.map(String).join(' ')); },
          error: (...args) => { this.logs.push(args.map(String).join(' ')); }
        };
      `, context);
      const result = vm.runInContext(code, context, { timeout: timeoutMs });
      // Safely serialize logs inside VM realm to prevent host prototype pollution
      let logs = [];
      try {
        const rawJson = vm.runInContext('JSON.stringify(this.logs)', context);
        logs = JSON.parse(rawJson || '[]');
      } catch {
        logs = [];
      }
      res.end(JSON.stringify({
        exitCode: 0,
        stdout: Array.isArray(logs) ? logs.join('\n') : '',
        result: result !== undefined ? String(result) : undefined,
        durationMs: Date.now() - start
      }));
    } catch (err) {
      res.end(JSON.stringify({
        exitCode: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - start
      }));
    }
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Eluvix Sandbox Sidecar] Listening on :${PORT}`);
});
