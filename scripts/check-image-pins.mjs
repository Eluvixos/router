#!/usr/bin/env node
/**
 * M-15: fail CI on floating / unpinned container image references.
 *
 * Checks:
 *   - Dockerfiles: every FROM must pin an exact version tag AND a
 *     @sha256: digest (e.g. `FROM node:22.24.0-alpine@sha256:...`).
 *   - Compose files: every `image:` must pin an exact version tag AND
 *     a @sha256: digest, and must never be `:latest`.
 *   - The sandbox default image in router-core must be pinned the same way.
 *
 * Usage: node scripts/check-image-pins.mjs
 * Exit code 0 when all references are pinned, 1 otherwise.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const failures = [];

function checkFile(relPath, lines, predicate, label) {
  lines.forEach((line, idx) => {
    const m = predicate(line);
    if (m) failures.push(`${relPath}:${idx + 1}: ${label}: ${line.trim()}`);
  });
}

function isPinnedRef(ref) {
  // Exact version tag + digest, e.g. node:22.24.0-alpine@sha256:<64 hex>
  return /^[^:\s]+:[^:\s@]+@sha256:[0-9a-f]{64}$/.test(ref);
}

// Dockerfiles
const dockerfiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walk(full);
    } else if (entry.name === 'Dockerfile') {
      dockerfiles.push(full);
    }
  }
}
walk(root);
for (const file of dockerfiles) {
  const rel = path.relative(root, file);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  checkFile(rel, lines, (line) => {
    const m = /^FROM\s+(\S+)/.exec(line.trim());
    if (!m) return null;
    // Multi-stage references (FROM base AS deps) are stage names, not images.
    if (!m[1].includes(':') && !m[1].includes('/')) return null;
    return !isPinnedRef(m[1]) ? m[1] : null;
  }, 'unpinned FROM');
}

// Compose files
const composeFiles = [
  'docker/compose/inference.yml',
  'docker-compose.yml',
  'docker-compose.prod.yml',
  'docker-compose.amd.yml',
  'docker-compose.cpu.yml',
  'docker-compose.nvidia.yml',
];
for (const rel of composeFiles) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) continue;
  const lines = fs.readFileSync(full, 'utf8').split('\n');
  checkFile(rel, lines, (line) => {
    const m = /^\s*image:\s*(\S+)/.exec(line);
    if (!m) return null;
    const ref = m[1].replace(/^["']|["']$/g, '');
    return !isPinnedRef(ref) ? ref : null;
  }, 'unpinned image:');
  checkFile(rel, lines, (line) => /:latest\b/.test(line) ? line : null, 'floating :latest tag');
}

// Sandbox default image
const sandboxFile = 'packages/router-core/src/sandbox/index.ts';
const sandbox = fs.readFileSync(path.join(root, sandboxFile), 'utf8');
for (const line of sandbox.split('\n')) {
  if (!line.includes('image:')) continue;
  for (const m of line.matchAll(/['"]node:[^'"]+['"]/g)) {
    const ref = m[0].slice(1, -1);
    if (!isPinnedRef(ref)) failures.push(`${sandboxFile}: unpinned sandbox image: ${ref}`);
  }
}

if (failures.length > 0) {
  console.error('Image pin check FAILED — floating / unpinned image references found:');
  for (const f of failures) console.error(`  ${f}`);
  console.error('Pin exact versions with @sha256: digests (see M-15).');
  process.exit(1);
}
console.log('Image pin check passed.');
