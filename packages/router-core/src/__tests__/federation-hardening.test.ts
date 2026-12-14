import { describe, it, expect } from 'vitest';
import {
  buildEluvixPeerAuthHeaders,
  eluvixPeerEndpointProblem,
  nextEluvixPeerHops,
} from '../eluvix-peer.js';
import { parseModelDetails, sanitizeDiscoveredModelId, MAX_DISCOVERED_MODELS } from '../discovery.js';
import { modelfileProblem } from '../provider.js';
import { validateProviderServerUrl } from '../db.js';

describe('federation hardening (audit slice A)', () => {
  it('rejects plain-http peer endpoints to non-loopback hosts', () => {
    expect(eluvixPeerEndpointProblem('http://10.0.0.50:3588')).toBeTruthy();
    expect(eluvixPeerEndpointProblem('http://127.0.0.1:3001')).toBeNull();
    expect(eluvixPeerEndpointProblem('https://10.0.0.50:3588')).toBeNull();
    expect(eluvixPeerEndpointProblem('https://user:pass@10.0.0.50:3588')).toBeTruthy();
  });

  it('removed admin-password auth mode throws instead of sending the password', () => {
    expect(() => buildEluvixPeerAuthHeaders('secret', 'admin-password' as never)).toThrow(/removed/);
    expect(buildEluvixPeerAuthHeaders('elx_test', 'api-key').Authorization).toBe('Bearer elx_test');
  });

  it('hops always increment', () => {
    expect(nextEluvixPeerHops(null)).toBe(1);
    expect(nextEluvixPeerHops('1')).toBe(2);
    expect(nextEluvixPeerHops('garbage')).toBe(1);
  });

  it('caps and sanitizes peer-supplied model lists', () => {
    expect(sanitizeDiscoveredModelId('<script>alert(1)</script>')).toBeNull();
    expect(sanitizeDiscoveredModelId('x'.repeat(300))).toBeNull();
    const many = { data: Array.from({ length: 2000 }, (_, i) => ({ id: `model-${i}` })) };
    expect(parseModelDetails(many).models.length).toBe(MAX_DISCOVERED_MODELS);
  });

  it('Modelfile allowlist rejects adapters, paths and unknown directives', () => {
    expect(modelfileProblem('FROM llama3.1:8b\nPARAMETER temperature 0.7\nSYSTEM "hi"')).toBeNull();
    expect(modelfileProblem('FROM /etc/passwd')).toBeTruthy();
    expect(modelfileProblem('FROM llama3.1\nADAPTER /tmp/x.gguf')).toBeTruthy();
    expect(modelfileProblem('FROM registry.example.com/model')).toBeTruthy();
    expect(modelfileProblem('FROM a\nFROM b')).toBeTruthy();
    expect(modelfileProblem('FROM a\nPARAMETER num_ctx notanumber')).toBeTruthy();
  });

  it('provider server URL rejects metadata hosts even over https', () => {
    expect(validateProviderServerUrl('https://169.254.169.254')).toBeTruthy();
    expect(validateProviderServerUrl('https://100.100.100.200')).toBeTruthy();
    expect(validateProviderServerUrl('https://api.billama.dev')).toBeNull();
  });
});
