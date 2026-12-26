import { describe, it, expect, afterEach } from 'vitest';
import { buildChildEnv, CHILD_ENV_DENYLIST } from '../harness/env.js';
import { isToolAutoApproved } from '../harness/approval.js';

/**
 * Unit tests for the Tier 2 helper modules (audit H-1 env scrub, M-4
 * approval allowlist). These modules are new in this tier, so this file
 * has no pre-fix counterpart — the tier's negative controls live in
 * sec-t2-regressions.test.ts, which exercises pre-existing public APIs.
 */

const ADMIN_PW = 'ADMIN' + '_PASSWORD';
const NEXTAUTH = 'NEXTAUTH' + '_SECRET';
const MEM0 = 'MEM0' + '_API_KEY';
const OVK = 'OPENVIKING' + '_API_KEY';
const MULTICA = 'MULTICA' + '_TOKEN';
const BAO = 'BAO' + '_TOKEN';
const VAULT = 'VAULT' + '_TOKEN';
const PC_HMAC_A = 'PAPERCLIP_ELUVIX_HMAC' + '_SECRET';
const PC_HMAC_B = 'ELUVIX_PAPERCLIP_HMAC' + '_SECRET';
const PC_TEST_HMAC = 'ELUVIX_PC_TEST_HMAC' + '_SECRET';
const TEST_UPSTREAM = 'ELUVIX_TEST_UPSTREAM' + '_SECRET';
const CLAUDEMEM = 'CLAUDE_MEM_LOCAL_API' + '_TOKEN';
const ELUVIX_KEY = 'ELUVIX' + '_API_KEY';
const OAI_KEY = 'OPENAI' + '_API_KEY';
const OAI_BASE = 'OPENAI' + '_API_BASE';
// Non-ELUVIX_* name: buildChildEnv strips every ELUVIX_* var except
// ELUVIX_ORIGIN/ELUVIX_HOPS (router config/secrets must not reach agents).
const KEEP = 'OPERATOR_KEEP_ME';

describe('H-1: buildChildEnv denylist scrub (D3)', () => {
  afterEach(() => {
    delete process.env[ADMIN_PW];
    delete process.env[NEXTAUTH];
    delete process.env[MEM0];
    delete process.env[OVK];
    delete process.env[MULTICA];
    delete process.env[BAO];
    delete process.env[VAULT];
    delete process.env[PC_HMAC_A];
    delete process.env[PC_HMAC_B];
    delete process.env[PC_TEST_HMAC];
    delete process.env[TEST_UPSTREAM];
    delete process.env[CLAUDEMEM];
    delete process.env[ELUVIX_KEY];
    delete process.env[OAI_KEY];
    delete process.env[OAI_BASE];
    delete process.env[KEEP];
  });

  it('strips the router credentials and memory-provider keys, keeps the rest', () => {
    process.env[ADMIN_PW] = 'dummy-admin';
    process.env[NEXTAUTH] = 'dummy-secret';
    process.env[MEM0] = 'dummy-mem0';
    process.env[OVK] = 'dummy-ovk';
    process.env[MULTICA] = 'mul_dummy';
    process.env[BAO] = 'dummy-bao';
    process.env[VAULT] = 'dummy-vault';
    process.env[PC_HMAC_A] = 'dummy-pc-a';
    process.env[PC_HMAC_B] = 'dummy-pc-b';
    process.env[PC_TEST_HMAC] = 'dummy-pc-test';
    process.env[TEST_UPSTREAM] = 'dummy-upstream';
    process.env[CLAUDEMEM] = 'dummy-claudemem';
    process.env[ELUVIX_KEY] = 'elx_dummy';
    process.env[OAI_KEY] = 'sk-dummy-ambient';
    process.env[OAI_BASE] = 'https://ambient.example/v1';
    process.env[KEEP] = 'keep-me';

    const env = buildChildEnv({ ELUVIX_ORIGIN: 'harness' });
    expect(env[ADMIN_PW]).toBeUndefined();
    expect(env[NEXTAUTH]).toBeUndefined();
    expect(env[MEM0]).toBeUndefined();
    expect(env[OVK]).toBeUndefined();
    // MULTICA_TOKEN is denylisted like the rest: the multica adapter is
    // the single spawn site that may carry it, via direct assignment
    // after buildChildEnv returns — never via extra, never via process.env.
    expect(env[MULTICA]).toBeUndefined();
    // Hunt-3 B-M5: the Vault/Bao token and both paperclip HMAC secret
    // spellings (plus the test-only secrets of the same class) are
    // scrubbed too — a spawned agent holding them could read every
    // SecretRef-stored upstream key or forge paperclip context.
    expect(env[BAO]).toBeUndefined();
    expect(env[VAULT]).toBeUndefined();
    expect(env[PC_HMAC_A]).toBeUndefined();
    expect(env[PC_HMAC_B]).toBeUndefined();
    expect(env[PC_TEST_HMAC]).toBeUndefined();
    expect(env[TEST_UPSTREAM]).toBeUndefined();
    // Audit M11: the router's own ClaudeMem credential is scrubbed too —
    // a spawned agent holding it could call the local ClaudeMem worker
    // as the router.
    expect(env[CLAUDEMEM]).toBeUndefined();
    // ELUVIX_API_KEY is denylisted like MULTICA_TOKEN: the harness2
    // adapter is the single spawn site that may carry the chat-scoped
    // gateway key, via direct assignment after buildChildEnv returns.
    expect(env[ELUVIX_KEY]).toBeUndefined();
    // cai harness: ambient provider key/base are denylisted by name so
    // the cai adapter is the single spawn site that may set them, via
    // direct assignment after buildChildEnv returns (scoped elx_ key +
    // gateway base only) — never inherited from the router environment.
    expect(env[OAI_KEY]).toBeUndefined();
    expect(env[OAI_BASE]).toBeUndefined();
    expect(env[KEEP]).toBe('keep-me');
    expect(env.ELUVIX_ORIGIN).toBe('harness');
    expect(typeof env.PATH).toBe('string');
    // The denylist constant itself names exactly the scrubbed keys.
    expect([...CHILD_ENV_DENYLIST].sort()).toEqual(
      [ADMIN_PW, MEM0, MULTICA, NEXTAUTH, OVK, BAO, VAULT, PC_HMAC_A, PC_HMAC_B, PC_TEST_HMAC, TEST_UPSTREAM, CLAUDEMEM, ELUVIX_KEY, OAI_KEY, OAI_BASE].sort()
    );
  });

  it('extras cannot re-introduce a denied key', () => {
    const env = buildChildEnv({ [ADMIN_PW]: 'sneaky' });
    expect(env[ADMIN_PW]).toBeUndefined();
  });

  it('does not mutate process.env', () => {
    process.env[ADMIN_PW] = 'still-here-in-process';
    buildChildEnv();
    expect(process.env[ADMIN_PW]).toBe('still-here-in-process');
  });
});

describe('M-4: isToolAutoApproved exact-allowlist semantics', () => {
  it('never approves under auto-deny or surface, even with an allowlist', () => {
    expect(isToolAutoApproved('auto-deny', ['read_file'], ['read_file'])).toBe(false);
    expect(isToolAutoApproved('surface', ['read_file'], ['read_file'])).toBe(false);
  });

  it('approves nothing when the allowlist is empty or absent', () => {
    expect(isToolAutoApproved('auto-approve-readonly', ['read_file'], [])).toBe(false);
    expect(isToolAutoApproved('auto-approve-readonly', ['read_file'], undefined)).toBe(false);
    expect(isToolAutoApproved('read-only', ['read_file'], undefined)).toBe(false);
  });

  it('approves only exact matches, for both auto-approve policies', () => {
    expect(isToolAutoApproved('auto-approve-readonly', ['read_file'], ['read_file'])).toBe(true);
    expect(isToolAutoApproved('read-only', ['read_file'], ['read_file'])).toBe(true);
    // Prefix / pattern resemblance is not a match (the pre-fix defect).
    expect(isToolAutoApproved('auto-approve-readonly', ['read_and_delete'], ['read_file'])).toBe(false);
    expect(isToolAutoApproved('auto-approve-readonly', ['read_file '], ['read_file'])).toBe(false);
    expect(isToolAutoApproved('auto-approve-readonly', ['Read_File'], ['read_file'])).toBe(false);
  });

  it('matches when any supplied identifier is allowlisted', () => {
    expect(isToolAutoApproved('auto-approve-readonly', ['fancy title', 'read_file'], ['read_file'])).toBe(true);
    expect(isToolAutoApproved('auto-approve-readonly', ['', 'other_tool'], ['read_file'])).toBe(false);
  });
});
