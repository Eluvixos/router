#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveMcpStdioEntry() {
  const candidates = [];

  if (process.env.ELUVIX_MCP_ENTRY) {
    candidates.push(path.resolve(process.env.ELUVIX_MCP_ENTRY));
  }
  if (process.env.ELUVIX_REPO_DIR) {
    candidates.push(
      path.resolve(process.env.ELUVIX_REPO_DIR, 'packages', 'router-core', 'dist', 'mcp-stdio.js')
    );
  }

  const rawScript = fileURLToPath(import.meta.url);
  let realScript = rawScript;
  try {
    realScript = fs.realpathSync(rawScript);
  } catch {}

  for (const scriptPath of [realScript, rawScript]) {
    candidates.push(
      path.resolve(path.dirname(scriptPath), '..', '..', '..', 'packages', 'router-core', 'dist', 'mcp-stdio.js')
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  process.stderr.write(
    `[eluvix-mcp] Could not locate built MCP stdio entrypoint (packages/router-core/dist/mcp-stdio.js).\n` +
      `Checked:\n${candidates.map((c) => `  - ${c}`).join('\n')}\n` +
      `Run "pnpm --filter @eluvixos/router-core build" in your Eluvix checkout or set ELUVIX_REPO_DIR.\n`
  );
  process.exit(1);
}

const entryPath = resolveMcpStdioEntry();
const mod = await import(pathToFileURL(entryPath).href);
await mod.runEluvixMcpStdioServer(process.argv.slice(2));
