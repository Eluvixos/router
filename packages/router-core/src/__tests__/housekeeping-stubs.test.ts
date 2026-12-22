import { describe, it, expect } from 'vitest';
import {
  createCalendarService, createInMemoryCalendarStore, calendarBriefingSection,
  hasSecretaryFeatureScopes,
} from '../calendar.js';
import {
  createMockupService, validateMockupSpec, renderMockupHtml, hasMockupScopes,
} from '../mockup.js';
import {
  decideApproval, createApprovalService, approvalPayloadHash,
  hasDomainWriteScopes, pendingApprovalsNeedsUser,
} from '../approvals.js';
import { DESIGNER_TOOL_MANIFEST } from '../briefings.js';

describe('calendar/reminders', () => {
  it('CRUD with ownership isolation and validation', () => {
    const svc = createCalendarService({ store: createInMemoryCalendarStore() });
    const ev = svc.createEvent('u1', { title: 'Dentist', startsAt: '2026-12-18T15:00:00Z' });
    expect(svc.listEvents('u1')).toHaveLength(1);
    expect(() => svc.getEvent('u2', ev.id)).toThrow(/No calendar event/);
    expect(() => svc.createEvent('u1', { title: 'X', startsAt: 'nope' })).toThrow();
    expect(() => svc.createEvent('u1', { title: 'X', startsAt: '2026-12-18T15:00:00Z', endsAt: '2026-12-18T14:00:00Z' })).toThrow();
    const updated = svc.updateEvent('u1', ev.id, { location: 'Clinic' });
    expect(updated.location).toBe('Clinic');
    svc.deleteEvent('u1', ev.id);
    expect(svc.listEvents('u1')).toHaveLength(0);

    const rem = svc.createReminder('u1', { title: 'Water plants', dueAt: '2026-12-18T09:00:00Z' });
    expect(svc.listReminders('u1', { status: 'pending' })).toHaveLength(1);
    svc.updateReminder('u1', rem.id, { status: 'done' });
    expect(svc.listReminders('u1', { status: 'pending' })).toHaveLength(0);
  });
  it('briefing section: today events + due reminders in needsUser', () => {
    const svc = createCalendarService({ store: createInMemoryCalendarStore() });
    svc.createEvent('u1', { title: 'Standup', startsAt: '2026-12-18T14:00:00Z' });
    svc.createReminder('u1', { title: 'Pay invoice', dueAt: '2026-12-18T08:00:00Z' });
    svc.createReminder('u1', { title: 'Future', dueAt: '2026-12-25T08:00:00Z' });
    const section = calendarBriefingSection(svc, 'u1', new Date('2026-12-18T12:00:00Z'));
    expect(section.status).toBe('ok');
    expect(section.headline).toContain('1 event today, 1 reminder due');
    expect(section.needsUser).toEqual(['Reminder due: Pay invoice.']);
  });
  it('secretary scope gate is strict', () => {
    expect(hasSecretaryFeatureScopes(['calendar', 'persona:secretary'], 'calendar')).toBe(true);
    expect(hasSecretaryFeatureScopes(['calendar'], 'calendar')).toBe(false);
    expect(hasSecretaryFeatureScopes(['*'], 'reminders')).toBe(true);
    expect(hasSecretaryFeatureScopes(undefined, 'calendar')).toBe(false);
  });
});

describe('designer mockup', () => {
  it('validates, renders escaped self-contained HTML, manifest available', () => {
    const spec = validateMockupSpec({
      title: 'Landing <b>page</b>', accent: '#3366ff',
      sections: [{ heading: 'Hero & more', body: 'Hello "world"', items: ['Fast', 'Safe'], kind: 'hero' }],
    });
    const html = renderMockupHtml(spec);
    expect(html).toContain('Landing &lt;b&gt;page&lt;/b&gt;');
    expect(html).not.toContain('<script');
    expect(html).not.toMatch(/https?:\/\//);
    expect(DESIGNER_TOOL_MANIFEST.find((e) => e.family === 'mockup')?.available).toBe(true);
  });
  it('rejects injection-shaped input', () => {
    for (const bad of [
      { title: '<script>alert(1)</script>', sections: [{ heading: 'H' }] },
      { title: 'T', sections: [{ heading: 'H', body: 'x onerror=alert(1)' }] },
      { title: 'T', sections: [{ heading: 'javascript:alert(1)' }] },
      { title: 'T', accent: 'red;}</style><script>', sections: [{ heading: 'H' }] },
    ]) {
      expect(() => validateMockupSpec(bad)).toThrow();
    }
  });
  it('store + accept/reject records preference', async () => {
    const prefs: any[] = [];
    const svc = createMockupService({ recordPreference: async (p) => { prefs.push(p); } });
    const m = svc.createMockup('u1', { title: 'Dash', sections: [{ heading: 'Main' }] });
    expect(svc.getMockup('u1', m.id).status).toBe('pending');
    expect(() => svc.getMockup('u2', m.id)).toThrow();
    const decided = await svc.decideMockup('u1', m.id, 'accepted');
    expect(decided.status).toBe('accepted');
    expect(prefs[0]).toMatchObject({ kind: 'preference' });
    expect(hasMockupScopes(['mockup', 'persona:designer'])).toBe(true);
    expect(hasMockupScopes(['mockup'])).toBe(false);
  });
});

describe('approvals', () => {
  it('decision matrix: voice never merge/payment/health/finance/publish', () => {
    for (const kind of ['merge', 'payment', 'health-write', 'finance-write', 'publish', 'deploy', 'unknown-kind']) {
      expect(decideApproval({ kind, channel: 'voice' }).allowed, kind).toBe(false);
    }
    expect(decideApproval({ kind: 'file-issue', channel: 'voice' }).allowed).toBe(true);
    expect(decideApproval({ kind: 'run-report', channel: 'voice' }).allowed).toBe(true);
    expect(decideApproval({ kind: 'merge', channel: 'tap' }).allowed).toBe(true);
    expect(decideApproval({ kind: 'merge', channel: 'tap' }).requiresApproval).toBe(true);
  });
  it('payload hash, expiry, idempotent decide, voice refusal', async () => {
    const audits: string[] = [];
    let now = new Date('2026-12-18T12:00:00Z');
    const svc = createApprovalService({
      now: () => now,
      audit: (e) => { audits.push(e.action); },
      config: { writeEnabled: true, dryRun: true },
    });
    const a = svc.createApproval('u1', {
      kind: 'file-issue', title: 'File bug',
      payload: { repo: 'o/r', body: 'details' },
    });
    expect(a.payloadHash).toBe(approvalPayloadHash({ repo: 'o/r', body: 'details' }));
    expect(pendingApprovalsNeedsUser([a])).toHaveLength(1);
    await expect(svc.decideApproval('u1', a.id, {
      decision: 'approved', channel: 'voice', payloadHash: 'deadbeef',
    })).rejects.toThrow(/hash mismatch/);
    const decided = await svc.decideApproval('u1', a.id, {
      decision: 'approved', channel: 'voice', payloadHash: a.payloadHash,
    });
    expect(decided.status).toBe('executed');
    expect(decided.result).toMatchObject({ dryRun: true, repo: 'o/r' });
    // Idempotent re-decide
    const again = await svc.decideApproval('u1', a.id, { decision: 'approved', channel: 'tap' });
    expect(again.status).toBe('executed');
    expect(audits).toContain('approval.create');

    const merge = svc.createApproval('u1', { kind: 'merge', title: 'Merge PR', ttlHours: 1 });
    await expect(svc.decideApproval('u1', merge.id, { decision: 'approved', channel: 'voice' }))
      .rejects.toThrow(/Voice may never approve/);
    now = new Date('2026-12-18T14:00:00Z');
    await expect(svc.decideApproval('u1', merge.id, { decision: 'approved', channel: 'tap' }))
      .rejects.toThrow(/expired/);
    expect(hasDomainWriteScopes(['domain-write', 'persona:secretary'])).toBe(true);
    expect(hasDomainWriteScopes(['domain-write'])).toBe(false);
  });
  it('audit failure is fatal', () => {
    const svc = createApprovalService({ audit: () => { throw new Error('db down'); } });
    expect(() => svc.createApproval('u1', { kind: 'file-issue', title: 'T' })).toThrow(/audit failed/);
  });
  it('write adapter refuses when writeEnabled is off (dry-run default needs enable)', async () => {
    const svc = createApprovalService({ audit: () => {} });
    const a = svc.createApproval('u1', { kind: 'file-issue', title: 'T', payload: { repo: 'o/r' } });
    const decided = await svc.decideApproval('u1', a.id, { decision: 'approved', channel: 'tap' });
    expect(decided.status).toBe('failed');
    expect(decided.error).toMatch(/not enabled/);
  });
});
