import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { generateRandomLetters, getOrCreateAuthConfig, verifyAdminPassword } from '../auth.js';

describe('Authentication & XDG Directory Generation', () => {
  const testDir = path.join(os.tmpdir(), `eluvix-test-${Date.now()}`);
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.XDG_CONFIG_HOME = path.join(testDir, 'config');
    process.env.XDG_DATA_HOME = path.join(testDir, 'data');
    delete process.env.ADMIN_PASSWORD;
    delete process.env.NEXTAUTH_SECRET;
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('generates a random 8-letter alphabetical password when specified', () => {
    const password = generateRandomLetters(8);
    expect(password).toHaveLength(8);
    expect(/^[a-zA-Z]{8}$/.test(password)).toBe(true);
  });

  it('generates XDG config directory and auth.json if not present', () => {
    const result = getOrCreateAuthConfig('eluvix-test');
    expect(result.isNew).toBe(true);
    expect(fs.existsSync(result.configDir)).toBe(true);
    expect(fs.existsSync(result.authFile)).toBe(true);
    expect(result.adminPassword).toHaveLength(24);
    expect(/^[a-zA-Z]{24}$/.test(result.adminPassword)).toBe(true);

    const saved = JSON.parse(fs.readFileSync(result.authFile, 'utf8'));
    // M-4: the plaintext password is returned once at creation, but
    // auth.json stores only a scrypt hash — never the plaintext.
    expect(saved.adminPassword).toBeUndefined();
    expect(typeof saved.adminPasswordHash).toBe('string');
    expect(saved.adminPasswordHash.startsWith('scrypt:')).toBe(true);
    expect(verifyAdminPassword(result.adminPassword, saved.adminPasswordHash)).toBe(true);
    expect(saved.nextAuthSecret).toBe(result.nextAuthSecret);
  });

  it('persists and reloads the generated password on subsequent calls', () => {
    const firstResult = getOrCreateAuthConfig('eluvix-test');
    const secondResult = getOrCreateAuthConfig('eluvix-test');

    expect(secondResult.isNew).toBe(false);
    // M-4: the plaintext is not stored, so a later call cannot return
    // it; the stored scrypt hash still verifies the first-run password.
    expect(secondResult.adminPassword).toBe('');
    expect(secondResult.adminPasswordHash).toBe(firstResult.adminPasswordHash);
    expect(verifyAdminPassword(firstResult.adminPassword, secondResult.adminPasswordHash)).toBe(true);
    expect(secondResult.nextAuthSecret).toBe(firstResult.nextAuthSecret);
  });

  it('respects environment overrides if ADMIN_PASSWORD is set', () => {
    process.env.ADMIN_PASSWORD = 'custom_override';
    const result = getOrCreateAuthConfig('eluvix-test');
    expect(result.adminPassword).toBe('custom_override');
  });
});
