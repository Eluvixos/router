#!/usr/bin/env node
/**
 * Installs (or removes) the repository's `plugins/eluvix` bundle into the
 * local Google Antigravity global plugins directory (`~/.gemini/config/plugins/eluvix`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sourcePluginDir = path.join(repoRoot, 'plugins', 'eluvix');
const builtEntry = path.join(repoRoot, 'packages', 'router-core', 'dist', 'mcp-stdio.js');

const args = process.argv.slice(2);
let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'eluvix');
let uninstall = false;
let force = false;
let dryRun = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--target' && args[i + 1]) {
    targetDir = path.resolve(args[++i]);
  } else if (a === '--uninstall') {
    uninstall = true;
  } else if (a === '--force') {
    force = true;
  } else if (a === '--dry-run' || a === '-n') {
    dryRun = true;
  } else if (a === '--help' || a === '-h') {
    console.log(
      'Usage: node scripts/install-antigravity-plugin.mjs [--target <dir>] [--force] [--uninstall] [--dry-run]'
    );
    process.exit(0);
  }
}

if (uninstall) {
  let stat = null;
  try {
    stat = fs.lstatSync(targetDir);
  } catch {}
  if (!stat) {
    console.log(`Nothing to uninstall: ${targetDir} does not exist.`);
    process.exit(0);
  }
  if (!stat.isSymbolicLink() && !force) {
    console.error(`Refusing to remove non-symlink directory ${targetDir} without --force.`);
    process.exit(1);
  }
  if (!dryRun) {
    if (stat.isSymbolicLink()) fs.unlinkSync(targetDir);
    else fs.rmSync(targetDir, { recursive: true, force: true });
  }
  console.log(`${dryRun ? '[dry-run] Would remove' : 'Removed'} ${targetDir}`);
  process.exit(0);
}

if (!fs.existsSync(sourcePluginDir)) {
  console.error(`Plugin source directory missing: ${sourcePluginDir}`);
  process.exit(1);
}

if (!fs.existsSync(builtEntry)) {
  console.warn(
    `[warn] Built MCP stdio binary not found at ${builtEntry}.\n` +
      `       Run "pnpm --filter @eluvixos/router-core build" before enabling the plugin in Antigravity.`
  );
}

let existing = null;
try {
  existing = fs.lstatSync(targetDir);
} catch {}

if (existing) {
  if (existing.isSymbolicLink()) {
    const curTarget = fs.readlinkSync(targetDir);
    if (path.resolve(path.dirname(targetDir), curTarget) === path.resolve(sourcePluginDir)) {
      console.log(`Already installed: ${targetDir} -> ${sourcePluginDir}`);
      process.exit(0);
    }
    if (!dryRun) fs.unlinkSync(targetDir);
  } else if (force) {
    if (!dryRun) fs.rmSync(targetDir, { recursive: true, force: true });
  } else {
    console.error(
      `Refusing to overwrite existing non-symlink path ${targetDir}. Pass --force to replace it.`
    );
    process.exit(1);
  }
}

if (!dryRun) {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.symlinkSync(sourcePluginDir, targetDir, 'dir');
}

console.log(`${dryRun ? '[dry-run] Would symlink' : 'Installed'} ${targetDir} -> ${sourcePluginDir}`);
