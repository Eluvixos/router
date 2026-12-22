import { describe, it, expect } from 'vitest';
import {
  createPaperclipConnector,
  createGitHubConnector,
  composeProgressReport,
  budgetAlertNeedsUser,
  type ConnectorFetch,
} from '../connectors.js';
import { createOpenProjectConnector, mirrorPaperclipGoalsToOpenProject } from '../openproject.js';
import { multicaCreateIssue, multicaListRuns, type MulticaCliRunner } from '../harness/multica.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const CTX = { userId: 'u', now: new Date('2026-12-18T12:00:00Z') };

describe('verification fixes', () => {
  it('Paperclip: scope=accessible, goals exclude achieved/cancelled, budget alert in nextActions', async () => {
    const urls: string[] = [];
    const fetchImpl: ConnectorFetch = async (url) => {
      urls.push(url);
      if (url.includes('/goals')) return json([
        { id: 'g1', title: 'A', status: 'active' },
        { id: 'g2', title: 'B', status: 'achieved' },
        { id: 'g3', title: 'C', status: 'cancelled' },
      ]);
      if (url.includes('/issues')) return json([]);
      return json([{ id: 'c1', name: 'Co', budgetMonthlyCents: '10000', spentMonthlyCents: 9000 }]);
    };
    const summary = await createPaperclipConnector({}, fetchImpl).summary(CTX);
    expect(urls[0]).toContain('/api/companies?scope=accessible');
    expect(summary.headline).toContain('1 goal');
    expect(summary.spendUsd).toBe(90);
    expect(summary.budgetUsd).toBe(100);
    expect(summary.nextActions.join(' ')).toMatch(/90% of its monthly budget/);
    expect(budgetAlertNeedsUser(summary)).toBe(true);
    const report = await composeProgressReport({
      connectors: [{ id: 'x', domain: 'companies', summary: async () => ({ ...summary, nextActions: [] }) }],
      userId: 'u',
    });
    expect(report.needsUser.join(' ')).toMatch(/budget/);
  });

  it('GitHub: per_page=100 pagination to cap, disclosed', async () => {
    const urls: string[] = [];
    const page = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `PR ${i}` }));
    const fetchImpl: ConnectorFetch = async (url) => {
      urls.push(url);
      if (url.includes('/issues')) return json([]);
      return json(page);
    };
    const summary = await createGitHubConnector({ repos: ['o/r'] }, fetchImpl).summary(CTX);
    expect(urls.some((u) => u.includes('per_page=100&page=5'))).toBe(true);
    expect(summary.headline).toContain('500 open pull requests');
    expect(summary.nextActions.join(' ')).toMatch(/capped at 500/);
  });

  it('OpenProject: pagination to cap with partial disclosure; mirror refuses without type id', async () => {
    const elements = Array.from({ length: 100 }, (_, i) => ({
      id: i, subject: `WP ${i}`, _links: { status: { title: 'New' } },
    }));
    const fetchImpl: ConnectorFetch = async () =>
      json({ total: 750, count: 100, _embedded: { elements } });
    const summary = await createOpenProjectConnector(
      { baseUrl: 'https://op.example.com', apiKey: 'k' }, fetchImpl
    ).summary(CTX);
    expect(summary.headline).toContain('partial: 500 of 750');
    expect(summary.nextActions.join(' ')).toMatch(/partial/);

    const refused = await mirrorPaperclipGoalsToOpenProject({
      config: { baseUrl: 'https://op.example.com', apiKey: 'k', mirrorEnabled: true, mirrorProjectId: 3 },
      goals: [{ id: 'g1', title: 'T', companyId: 'c1' }],
      fetchImpl,
    });
    expect(refused.refused).toBe(true);
    expect(refused.reason).toMatch(/mirrorTypeId/);
  });

  it('Multica: identifier is key (not UUID id), --status=todo, duplicate surfaces existing', async () => {
    const seen: string[][] = [];
    const runner: MulticaCliRunner = {
      async run(args) {
        seen.push(args);
        return { stdout: JSON.stringify({ id: 'uuid-1', identifier: 'MUL-7', status: 'todo' }), stderr: '', code: 0 };
      },
    };
    const issue = await multicaCreateIssue(runner, { title: 'T', description: 'D' }, 1000);
    expect(issue.key).toBe('MUL-7');
    expect(issue.id).toBe('uuid-1');
    expect(seen[0]).toContain('--status=todo');

    const dupRunner: MulticaCliRunner = {
      async run() { throw new Error('duplicate title: existing issue MUL-42 already exists'); },
    };
    const dup = await multicaCreateIssue(dupRunner, { title: 'T', description: 'D' }, 1000);
    expect(dup).toMatchObject({ key: 'MUL-42', duplicate: true });
  });

  it('Multica runs sorted newest-first by createdAt', async () => {
    const runner: MulticaCliRunner = {
      async run() {
        return {
          stdout: JSON.stringify([
            { id: 'old', status: 'completed', createdAt: '2026-12-17T10:00:00Z' },
            { id: 'new', status: 'running', created_at: '2026-12-18T10:00:00Z' },
          ]),
          stderr: '', code: 0,
        };
      },
    };
    const runs = await multicaListRuns(runner, 'MUL-7', 1000);
    expect(runs.map((r) => r.id)).toEqual(['new', 'old']);
  });
});
