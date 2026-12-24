import { describe, expect, it } from 'vitest';
import {
  auditSummary,
  autonomyDiff,
  chatCompletionText,
  debriefQueue,
  forgetProofLines,
  formatConfidence,
  groupEpisodicByDay,
  promotionBatch,
  type AutonomyTaskView,
  type DebriefItemView,
  type EpisodicItem,
  type SemanticItem,
} from '../secretary-console-ui';

const ep = (id: string, capturedAt: string): EpisodicItem => ({
  id,
  scope: 'projects',
  source: 'chat',
  sensitivity: 'internal',
  text: `record ${id}`,
  manifestId: null,
  capturedAt,
});

const fact = (over: Partial<SemanticItem>): SemanticItem => ({
  id: 'f1',
  scope: 'projects',
  subject: 'Eluvix',
  predicate: 'ships',
  object: 'Secretary',
  confidence: 0.92,
  effectiveConfidence: 0.92,
  decayed: false,
  evidenceIds: ['e1'],
  sensitiveCategory: null,
  status: 'candidate',
  firstSeen: '2026-12-01T00:00:00Z',
  lastSeen: '2026-12-20T00:00:00Z',
  ...over,
});

describe('Secretary console UI helpers (Phase 1c)', () => {
  it('groups the episodic timeline newest day first', () => {
    const groups = groupEpisodicByDay([
      ep('a', '2026-12-22T09:00:00Z'),
      ep('b', '2026-12-23T08:00:00Z'),
      ep('c', '2026-12-22T18:00:00Z'),
    ]);
    expect(groups.map((g) => g.day)).toEqual(['2026-12-23', '2026-12-22']);
    expect(groups[1].items.map((i) => i.id)).toEqual(['c', 'a']);
  });

  it('shows decayed confidence with its origin', () => {
    expect(formatConfidence(fact({}))).toBe('92%');
    expect(
      formatConfidence(fact({ effectiveConfidence: 0.61, decayed: true }))
    ).toBe('61% (decayed from 92%)');
  });

  it('promotion batch: silence is never approval (negative control)', () => {
    expect(promotionBatch({})).toEqual([]);
    expect(promotionBatch({ a: undefined, b: undefined })).toEqual([]);
    expect(promotionBatch({ b: 'reject', a: 'approve', c: undefined })).toEqual([
      { id: 'a', decision: 'approve' },
      { id: 'b', decision: 'reject' },
    ]);
  });

  it('autonomy diff sends only changed tasks, including reset to default', () => {
    const tasks: AutonomyTaskView[] = [
      { task: 'a', approval: 'tap', scopes: ['projects'], mode: 'prepare-and-tap', source: 'default' },
      { task: 'b', approval: 'voice', scopes: ['projects'], mode: 'autonomous', source: 'owner' },
    ];
    expect(autonomyDiff(tasks, {})).toEqual({});
    expect(autonomyDiff(tasks, { a: 'prepare-and-tap' })).toEqual({});
    expect(
      autonomyDiff(tasks, { a: 'read-only', b: 'prepare-and-tap' })
    ).toEqual({ a: 'read-only', b: 'prepare-and-tap' });
  });

  it('audit summary names included/excluded counts and reasons, never text', () => {
    const summary = auditSummary({
      seq: 1,
      id: 'ev1',
      timestamp: '2026-12-23T00:00:00Z',
      action: 'secretary.assembler.decided',
      resourceType: 'manifest',
      resourceId: 'm1',
      scope: 'projects',
      includedIds: ['p1', 'p2'],
      excluded: [
        { packetId: 'p3', source: 'health', reason: 'source_not_granted' },
        { packetId: null, source: 'family', reason: 'source_not_granted' },
      ],
      effectiveModelCeiling: 'local-only',
      details: {},
    });
    expect(summary).toBe(
      'scope projects · 2 included · 2 excluded (source_not_granted) · ceiling local-only'
    );
  });

  it('forget proof lines surface a non-zero recount as a warning', () => {
    const base = {
      counts: {
        episodic: 2, semantic: 1, procedural: 0, debrief: 0,
        fts: 2, embeddings: 0, legacyMemoryItems: 0,
      },
      selector: { queryHash: 'abc123' },
    };
    const ok = forgetProofLines({ ...base, verifiedRemaining: 0 });
    expect(ok).toContain('verified remaining after deletion: 0 (recount proof)');
    expect(ok).toContain('selector query hash: abc123');
    const bad = forgetProofLines({ ...base, verifiedRemaining: 3 });
    expect(bad.some((l) => l.startsWith('WARNING'))).toBe(true);
  });

  it('chat text extraction handles string and part-array content', () => {
    expect(
      chatCompletionText({ choices: [{ message: { content: 'hello' } }] })
    ).toBe('hello');
    expect(
      chatCompletionText({
        choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }],
      })
    ).toBe('ab');
    expect(chatCompletionText({})).toBe('');
    expect(chatCompletionText(null)).toBe('');
  });

  it('debrief queue: due first, deferred/resolved excluded', () => {
    const item = (over: Partial<DebriefItemView>): DebriefItemView => ({
      id: 'd1', scope: 'projects', kind: 'ambiguity', question: 'q?',
      proposedGuess: null, semantic: null, status: 'open', scheduledFor: null,
      createdAt: '2026-12-20T00:00:00Z', evidenceIds: [], ...over,
    });
    const queue = debriefQueue(
      [
        item({ id: 'later', status: 'scheduled', scheduledFor: '2027-01-01T00:00:00Z' }),
        item({ id: 'due', status: 'scheduled', scheduledFor: '2026-12-23T00:00:00Z', createdAt: '2026-12-22T00:00:00Z' }),
        item({ id: 'done', status: 'resolved' }),
        item({ id: 'open' }),
      ],
      '2026-12-24T00:00:00Z'
    );
    // Deferred (future-scheduled) items never resurface as current.
    expect(queue.map((i) => i.id)).toEqual(['due', 'open']);
  });
});
