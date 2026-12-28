import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { parse, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import next from 'next';
import {
  getOrCreateLocalCert,
  getOrCreateAuthConfig,
  collectLocalPeerSanDomains,
} from '@eluvixos/router-core';
import { resolveSafeRedirectHost } from './src/lib/redirect-host.mjs';

// The startup banner must print the Next.js version actually installed,
// not a hardcoded string that rots (audit hunt-3 C-L9: it printed 14.2.35
// while the app ships Next 16).
const require = createRequire(import.meta.url);
let nextVersion = 'unknown';
try {
  nextVersion = require('next/package.json').version;
} catch {
  // Banner only; a missing version must never block startup.
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env / .env.local from apps/nextjs and the monorepo root before
// resolving bind host, port, or auth settings (Next.js's own env loader
// runs later inside next()). Existing process.env values take precedence.
function loadEnvFiles() {
  const dirs = [__dirname, path.resolve(__dirname, '..', '..')];
  const files = ['.env.local', '.env'];
  for (const dir of dirs) {
    for (const file of files) {
      const envPath = path.join(dir, file);
      if (!fs.existsSync(envPath)) continue;
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const rawLine of content.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const eqIdx = line.indexOf('=');
          if (eqIdx <= 0) continue;
          const key = line.slice(0, eqIdx).trim().replace(/^export\s+/, '');
          if (!key || process.env[key] !== undefined) continue;
          let val = line.slice(eqIdx + 1).trim();
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1);
          }
          process.env[key] = val;
        }
      } catch {}
    }
  }
}
loadEnvFiles();
// Captured before getOrCreateAuthConfig() propagates the stored password
// into process.env — this is the value the OPERATOR actually set.
const operatorAdminPassword = process.env.ADMIN_PASSWORD;
const auth = getOrCreateAuthConfig();

// M-4: getOrCreateAuthConfig() returns a plaintext adminPassword ONLY
// on first-run generation (or when the operator supplied it via env,
// in which case it is already set). A hashed file-based password yields
// '' and must NOT be copied into process.env - bearer verification
// goes through verifyAdminPassword() against the scrypt hash in
// auth.json (see router-core auth.ts), and the Edge middleware passes
// non-env bearer tokens through to Node handlers for that check.
if (!process.env.ADMIN_PASSWORD && auth.adminPassword) {
  process.env.ADMIN_PASSWORD = auth.adminPassword;
}
if (!process.env.NEXTAUTH_SECRET) {
  process.env.NEXTAUTH_SECRET = auth.nextAuthSecret;
}

// L-1: the legacy Enclavix credential is removed. ~/.config/enclavix/
// auth.json is no longer loaded, LEGACY_ADMIN_PASSWORD is no longer
// honored anywhere (middleware, caller-identity, auth), and the
// login-driven migration in legacy-credential.ts is deleted. A forgotten
// copy of the old file can no longer retain admin access after a
// password rotation. Delete ~/.config/enclavix/auth.json if it exists.

// M-5: an operator-chosen ADMIN_PASSWORD shorter than 16 characters is
// brute-forceable even with login throttling. Fail startup instead of
// warning: the operator must choose a longer password (or unset it and
// let Eluvix generate a 24-letter one).
if (operatorAdminPassword && operatorAdminPassword.length < 16) {
  console.error(
    '  [Security] ADMIN_PASSWORD is only ' + operatorAdminPassword.length + ' characters. ' +
      'Use at least 16 characters for the admin password, or unset ADMIN_PASSWORD to let Eluvix generate one. Refusing to start.'
  );
  process.exit(1);
}

function parseNextAuthUrl() {
  const raw = process.env.NEXTAUTH_URL;
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function resolveHost() {
  const envHost = process.env.ELUVIX_HOST;
  if (envHost) return envHost;
  const nextAuthUrl = parseNextAuthUrl();
  if (nextAuthUrl?.hostname && nextAuthUrl.hostname !== '0.0.0.0') {
    return nextAuthUrl.hostname.replace(/^\[|\]$/g, '');
  }
  const raw = process.env.HOSTNAME || '';
  // Fall back to loopback if HOSTNAME is empty, '0.0.0.0', or a Docker hex container ID
  if (!raw || /^[0-9a-f]{12,}$/i.test(raw) || raw === '0.0.0.0') {
    return '127.0.0.1';
  }
  return raw;
}

const dev = process.env.NODE_ENV !== 'production';
const hostname = process.env.BIND_HOST || resolveHost();

/**
 * Whether the bind is confined to this machine. Drives decision D5
 * (plain-HTTP /api is refused on non-loopback binds) and the no-TLS
 * fallback (plain HTTP on a network interface is a fatal error, not a
 * silent downgrade — audit H-10).
 */
function isLoopbackBind(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}
const loopbackBind = isLoopbackBind(hostname);
// Parse a port env var. A non-numeric or out-of-range value used to flow
// straight into listen() and crash startup with ERR_SOCKET_BAD_PORT
// (audit hunt-3 C-L11); fall back to the default and say so loudly.
function parsePortEnv(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`[Eluvix] Invalid ${name}="${raw}": expected a TCP port 1-65535. Falling back to ${fallback}.`);
    return fallback;
  }
  return n;
}

const nextAuthParsed = parseNextAuthUrl();
const normalizedNextAuthHost =
  nextAuthParsed?.hostname && nextAuthParsed.hostname !== '0.0.0.0'
    ? nextAuthParsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    : null;
const httpsPort = process.env.PORT
  ? parsePortEnv(process.env.PORT, 3588, 'PORT')
  : nextAuthParsed?.port
    ? parsePortEnv(nextAuthParsed.port, 3588, 'NEXTAUTH_URL port')
    : 3588;
// HTTP redirect port (default 3580, or customizable via HTTP_PORT)
const httpPort = parsePortEnv(process.env.HTTP_PORT, 3580, 'HTTP_PORT');

const userProvidedNextAuthUrl = Boolean(process.env.NEXTAUTH_URL);
if (!userProvidedNextAuthUrl) {
  process.env.NEXTAUTH_URL = `https://${hostname}:${httpsPort}`;
}

// In development mode, clean any stale production build artifacts to prevent CSS/manifest mismatches
if (dev) {
  const buildIdPath = path.join(__dirname, '.next', 'BUILD_ID');
  if (fs.existsSync(buildIdPath)) {
    console.log('[Dev] Clearing stale production .next artifacts for clean development styling...');
    try {
      fs.rmSync(path.join(__dirname, '.next'), { recursive: true, force: true });
    } catch {}
  }
}

function sanitizeRedirectPath(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '/';
  let p = rawUrl.replace(/^\/+/, '/');
  p = p.replace(/[\r\n\0]/g, '');
  return p;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const app = next({ dev, dir: __dirname, hostname, port: httpsPort });
const handle = app.getRequestHandler();

async function startServer() {
  await app.prepare();

  const certDomains = Array.from(
    new Set(
      [
        ...collectLocalPeerSanDomains(hostname),
        hostname,
        nextAuthParsed?.hostname?.replace(/^\[|\]$/g, ''),
      ].filter((d) => d && d !== '0.0.0.0')
    )
  );
  const certs = getOrCreateLocalCert(certDomains);

  if (certs) {
    let currentPort = httpsPort;

    // 1. Primary HTTPS server for Next.js
    const httpsServer = createHttpsServer(
      { key: certs.key, cert: certs.cert },
      (req, res) => {
        // Redirect localhost to the canonical bind/NEXTAUTH_URL host to avoid NextAuth host mismatch issues
        if (req.headers.host && (req.headers.host === 'localhost' || req.headers.host.startsWith('localhost:'))) {
          const redirectHost = resolveSafeRedirectHost({
            hostHeader: req.headers.host,
            bindHost: hostname,
            nextAuthHost: normalizedNextAuthHost,
          });
          if (redirectHost !== 'localhost') {
            const safePath = sanitizeRedirectPath(req.url);
            const redirectUrl = `https://${redirectHost}:${currentPort}${safePath}`;
            res.writeHead(301, {
              Location: redirectUrl,
              'Content-Type': 'text/html'
            });
            res.end(`Redirecting to <a href="${escapeHtml(redirectUrl)}">${escapeHtml(redirectHost)}</a>...\n`);
            return;
          }
        }

        if (!req.headers['x-forwarded-proto']) {
          req.headers['x-forwarded-proto'] = 'https';
        }
        if (!req.headers['x-forwarded-host'] && req.headers.host) {
          req.headers['x-forwarded-host'] = req.headers.host;
        }
        const parsedUrl = parse(req.url, true);
        handle(req, res, parsedUrl);
      }
    );

    httpsServer.requestTimeout = 600000; // 10 mins for heavy LLM generations
    httpsServer.headersTimeout = 65000;

    httpsServer.on('clientError', (err, socket) => {
      if (socket && socket.writable) {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        } catch {}
      }
    });

    // 2. HTTP Server for Auto-Upgrade / Redirects
    // On a loopback bind, serves /api directly for plain HTTP clients
    // (local tooling), while upgrading browser navigation to HTTPS via
    // 308 Permanent Redirect. On a non-loopback bind, decision D5:
    // /api/* gets the 308 too — API credentials must never cross the
    // network in plaintext (audit H-10).
    const httpServer = createHttpServer((req, res) => {
      const parsedUrl = parse(req.url, true);
      if (loopbackBind && parsedUrl.pathname && parsedUrl.pathname.startsWith('/api/')) {
        handle(req, res, parsedUrl);
        return;
      }

      const safeHost = resolveSafeRedirectHost({
        hostHeader: req.headers.host,
        bindHost: hostname,
        nextAuthHost: normalizedNextAuthHost,
      });
      const safePath = sanitizeRedirectPath(req.url);
      const redirectUrl = `https://${safeHost}:${currentPort}${safePath}`;
      res.writeHead(308, {
        Location: redirectUrl,
        'Content-Type': 'text/html; charset=utf-8',
        Connection: 'close'
      });
      res.end(`Redirecting to <a href="${escapeHtml(redirectUrl)}">HTTPS</a>...\n`);
    });

    httpServer.requestTimeout = 600000;
    httpServer.headersTimeout = 65000;

    httpServer.on('upgrade', (req, socket) => {
      const safeHost = resolveSafeRedirectHost({
        hostHeader: req.headers.host,
        bindHost: hostname,
        nextAuthHost: normalizedNextAuthHost,
      });
      const safePath = sanitizeRedirectPath(req.url);
      const redirectUrl = `wss://${safeHost}:${currentPort}${safePath}`;
      socket.write(`HTTP/1.1 308 Permanent Redirect\r\nLocation: ${redirectUrl}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    });

    // 3. Dual-Protocol Demuxing Gateway on port 3588
    // Sniffs the first byte: 0x16 is TLS ClientHello -> httpsServer; otherwise plain HTTP -> httpServer
    const gateServer = createNetServer((socket) => {
      socket.on('error', () => {
        try { socket.destroy(); } catch {}
      });
      socket.setTimeout(10000, () => {
        try { socket.destroy(); } catch {}
      });
      socket.once('readable', () => {
        socket.setTimeout(0);
        const firstByte = socket.read(1);
        if (!firstByte) {
          try { socket.destroy(); } catch {}
          return;
        }
        socket.unshift(firstByte);
        if (firstByte[0] === 0x16) {
          httpsServer.emit('connection', socket);
        } else {
          httpServer.emit('connection', socket);
        }
      });
    });

    gateServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const nextPort = currentPort + 1;
        console.warn(`Port ${currentPort} is in use, trying ${nextPort}...`);
        currentPort = nextPort;
        gateServer.listen(currentPort, hostname);
      } else {
        console.error(err);
      }
    });

    gateServer.listen(currentPort, hostname, () => {
      if (!userProvidedNextAuthUrl) {
        process.env.NEXTAUTH_URL = `https://${hostname}:${currentPort}`;
      }

      console.log(`\n  ▲ Next.js ${nextVersion}`);
      console.log(`  - Local:        https://${hostname}:${currentPort}`);
      console.log(`  - Dual Protocol: http://${hostname}:${currentPort} and https://${hostname}:${currentPort} share one port (only browser navigation upgrades to HTTPS; /api/ stays plain HTTP by design)`);
      console.log(`  - TLS:          Enabled (mkcert)`);
      // The admin password is never printed (audit H-10): startup logs
      // end up in scrollback, screenshots, and bug reports. The auth
      // file path tells the operator where the credential lives.
      console.log(`  - Admin Pass:   [not printed — stored in ${auth.authFile}]`);
      console.log(`  - Config Path:  ${auth.authFile}`);

      // Optional extra redirect port for HTTP_PORT (default 3580)
      if (httpPort && httpPort !== currentPort) {
        httpServer.on('error', (err) => {
          if (err.code !== 'EADDRINUSE') {
            console.warn('[HTTP Redirect Server]', err.message);
          }
        });

        httpServer.listen(httpPort, hostname, () => {
          console.log(`  - Extra HTTP:   http://${hostname}:${httpPort} ➔ https://${hostname}:${currentPort}\n`);
        });
      } else {
        console.log('');
      }
    });
  } else {
    // No TLS available (mkcert missing or generation failed). Serving
    // plain HTTP on a network interface would expose the dashboard, the
    // API, and every credential in transit — that is a fatal startup
    // error, not a fallback (audit H-10). Plain HTTP survives only on a
    // loopback bind, where traffic never leaves the machine.
    if (!loopbackBind) {
      console.error('');
      console.error('  ✖ [Security] TLS unavailable and the bind address is not loopback.');
      console.error(`  ✖ Bind host "${hostname}" would expose the Eluvix dashboard and API over plaintext HTTP`);
      console.error('  ✖ on a network interface. Refusing to start.');
      console.error('  ✖ Fix: install mkcert (https://github.com/FiloSottile/mkcert), or bind to loopback');
      console.error('  ✖ with BIND_HOST=127.0.0.1 if this instance is only used locally.');
      console.error('');
      process.exit(1);
    }

    // Plain HTTP mode on loopback only (mkcert not available)
    let currentHttpPort = httpsPort;
    const server = createHttpServer((req, res) => {
      const parsedUrl = parse(req.url, true);
      handle(req, res, parsedUrl);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const nextPort = currentHttpPort + 1;
        console.warn(`Port ${currentHttpPort} is in use, trying ${nextPort}...`);
        currentHttpPort = nextPort;
        server.listen(currentHttpPort, hostname);
      } else {
        console.error(err);
      }
    });

    server.listen(currentHttpPort, hostname, () => {
      if (!userProvidedNextAuthUrl) {
        process.env.NEXTAUTH_URL = `http://${hostname}:${currentHttpPort}`;
      }
      console.log(`\n  ▲ Next.js ${nextVersion}`);
      console.log(`  - Local:        http://${hostname}:${currentHttpPort}`);
      console.log(`  - TLS:          Disabled (loopback bind only — plaintext HTTP is confined to this machine; install mkcert for TLS)`);
      console.log(`  - Admin Pass:   [not printed — stored in ${auth.authFile}]`);
      console.log(`  - Config Path:  ${auth.authFile}\n`);
    });
  }
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
