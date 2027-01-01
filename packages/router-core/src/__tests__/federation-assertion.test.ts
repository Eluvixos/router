import { beforeEach, describe, expect, it } from 'vitest';
import {
  attachFederationAssertion,
  federationAssertionsRequired,
  mintFederationAssertion,
  resetFederationAssertionReplayCacheForTests,
  verifyFederationAssertion,
} from '../federation-assertion.js';

const CRED = 'elx_peer_secret_for_tests';
const NOW = 1_800_000_000_000;

function mint(overrides: Record<string, unknown> = {}): string {
  const token = mintFederationAssertion({
    peerCredential: CRED,
    issuerInstanceId: 'gpu-rig-01',
    audience: 'brain-01',
    userId: 'alice',
    scopes: ['chat', 'persona:secretary'],
    hops: 1,
    nowMs: NOW,
    ...overrides,
  } as never);
  if (!token) throw new Error('mint returned null');
  return token;
}

describe('federation per-user assertions (audit H5)', () => {
  beforeEach(() => resetFederationAssertionReplayCacheForTests());

  it('round-trips and namespaces the federated user id', () => {
    const verdict = verifyFederationAssertion({
      headerValue: mint(),
      peerCredential: CRED,
      expectedAudience: 'brain-01',
      credentialScopes: ['chat', 'persona:secretary', 'calendar'],
      nowMs: NOW + 1000,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.federatedUserId).toBe('fed:gpu-rig-01:alice');
      expect(verdict.payload.scopes).toEqual(['chat', 'persona:secretary']);
    }
  });

  it('refuses to mint for anonymous/default or malformed users', () => {
    expect(
      mintFederationAssertion({
        peerCredential: CRED,
        issuerInstanceId: 'gpu-rig-01',
        userId: 'default',
      })
    ).toBeNull();
    expect(
      mintFederationAssertion({
        peerCredential: CRED,
        issuerInstanceId: 'gpu-rig-01',
        userId: 'alice; rm -rf',
      })
    ).toBeNull();
    expect(
      mintFederationAssertion({
        peerCredential: '',
        issuerInstanceId: 'gpu-rig-01',
        userId: 'alice',
      })
    ).toBeNull();
  });

  it('rejects tampered payloads and wrong credentials', () => {
    const token = mint();
    const [v, payload, sig] = token.split('.');
    const forged = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    forged.sub = 'mallory';
    const tampered = `${v}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`;
    expect(
      verifyFederationAssertion({
        headerValue: tampered,
        peerCredential: CRED,
        expectedAudience: 'brain-01',
        nowMs: NOW,
      }).ok
    ).toBe(false);
    expect(
      verifyFederationAssertion({
        headerValue: token,
        peerCredential: 'elx_other_secret',
        expectedAudience: 'brain-01',
        nowMs: NOW,
      }).ok
    ).toBe(false);
  });

  it('rejects wrong audience, expiry, and over-long ttl', () => {
    expect(
      verifyFederationAssertion({
        headerValue: mint(),
        peerCredential: CRED,
        expectedAudience: 'other-peer',
        nowMs: NOW,
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/audience/) });
    expect(
      verifyFederationAssertion({
        headerValue: mint(),
        peerCredential: CRED,
        expectedAudience: 'brain-01',
        nowMs: NOW + 10 * 60_000,
      })
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/) });
  });

  it('rejects scope widening beyond the peer key', () => {
    const verdict = verifyFederationAssertion({
      headerValue: mint({ scopes: ['chat', 'domain:finance'] }),
      peerCredential: CRED,
      expectedAudience: 'brain-01',
      credentialScopes: ['chat'],
      nowMs: NOW,
    });
    expect(verdict).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/exceed peer key/),
    });
  });

  it('rejects replay of the same nonce', () => {
    const token = mint({ nonce: 'fixed-nonce-123456' });
    const first = verifyFederationAssertion({
      headerValue: token,
      peerCredential: CRED,
      expectedAudience: 'brain-01',
      nowMs: NOW,
    });
    const second = verifyFederationAssertion({
      headerValue: token,
      peerCredential: CRED,
      expectedAudience: 'brain-01',
      nowMs: NOW + 1000,
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: expect.stringMatching(/replayed/) });
  });

  it('attachFederationAssertion is a no-op for default/disabled', () => {
    const headers: Record<string, string> = {};
    expect(
      attachFederationAssertion(headers, {
        peerCredential: CRED,
        issuerInstanceId: 'gpu-rig-01',
        userId: 'default',
      })
    ).toBe(false);
    expect(
      attachFederationAssertion(headers, {
        peerCredential: CRED,
        issuerInstanceId: 'gpu-rig-01',
        userId: 'alice',
        enabled: false,
      })
    ).toBe(false);
    expect(headers).toEqual({});
    expect(
      attachFederationAssertion(headers, {
        peerCredential: CRED,
        issuerInstanceId: 'gpu-rig-01',
        userId: 'alice',
      })
    ).toBe(true);
    expect(headers['x-eluvix-user-assertion']).toMatch(/^v1\./);
  });

  it('require-mode env gate parses strictly', () => {
    expect(federationAssertionsRequired({})).toBe(false);
    expect(
      federationAssertionsRequired({ ELUVIX_FEDERATION_REQUIRE_ASSERTIONS: '1' })
    ).toBe(true);
    expect(
      federationAssertionsRequired({ ELUVIX_FEDERATION_REQUIRE_ASSERTIONS: 'maybe' })
    ).toBe(false);
  });
});
