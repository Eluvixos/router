import { describe, it, expect } from 'vitest';
import { redactConfigForApi } from '@/lib/router';

describe('H1 sandbox token distribution', () => {
  it('redactConfigForApi strips sandbox authToken and approvals github token', () => {
    const redacted = redactConfigForApi({
      upstreams: [],
      sandbox: { enabled: true, authToken: 'sandbox-secret-value' },
      approvals: { writeEnabled: true, github: { token: 'ghp_secretvalue', repo: 'o/r' } },
    } as any);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain('sandbox-secret-value');
    expect(serialized).not.toContain('ghp_secretvalue');
    expect(redacted.sandbox.authTokenConfigured).toBe(true);
    expect(redacted.approvals.github.tokenConfigured).toBe(true);
    expect(redacted.approvals.github.repo).toBe('o/r');
  });
});
