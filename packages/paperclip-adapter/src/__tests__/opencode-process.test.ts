import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnOpenCodeServer } from '../server/opencode-process.js';

describe('L9 opencode serve auth', () => {
  it('sets per-run password env and readiness uses Basic auth', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-opencode-'));
    const script = `#!/usr/bin/env node
const http = require('node:http');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
const pw = process.env.OPENCODE_SERVER_PASSWORD || '';
if (!pw || pw !== process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_USERNAME !== 'opencode') {
  console.error('missing password env'); process.exit(2);
}
const expected = 'Basic ' + Buffer.from('opencode:' + pw).toString('base64');
http.createServer((req, res) => {
  if (req.headers.authorization !== expected) { res.writeHead(401); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]');
}).listen(port, '127.0.0.1');
`;
    fs.writeFileSync(path.join(dir, 'opencode'), script, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${dir}:${oldPath}`;
    try {
      const server = await spawnOpenCodeServer({
        binary: 'opencode', cwd: dir,
        env: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: 'config-must-not-win' },
        onLog: () => {},
      });
      try {
        expect(server.authHeader).toMatch(/^Basic /);
        const decoded = Buffer.from(server.authHeader.slice(6), 'base64').toString();
        expect(decoded).toMatch(/^opencode:[0-9a-f]{64}$/);
        expect(decoded).not.toContain('config-must-not-win');
        const unauth = await fetch(`${server.baseUrl}/session`);
        expect(unauth.status).toBe(401);
        const auth = await fetch(`${server.baseUrl}/session`, {
          headers: { Authorization: server.authHeader },
        });
        expect(auth.status).toBe(200);
      } finally {
        await server.stop();
      }
    } finally {
      process.env.PATH = oldPath;
    }
  }, 30_000);
});
