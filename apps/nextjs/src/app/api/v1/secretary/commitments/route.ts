import { maybeProxyToEluvixBrain } from '@/lib/eluvix-brain-proxy';
import { NextResponse } from 'next/server';
import { buildCommitmentsBoard, type Delegation } from '@eluvixos/router-core';
import {
  approvalService,
  calendarService,
  delegationService,
} from '@/lib/persona-routes';
import {
  callerHasScope,
  consoleErrorResponse,
  requireSecretaryConsoleCaller,
} from '@/lib/secretary-console-routes';

export const dynamic = 'force-dynamic';

/**
 * Commitments board (Phase 1c console).
 *
 * GET /api/v1/secretary/commitments?windowDays=7
 *   -> { ownerId, generatedAt, windowDays,
 *        counts: { remindersDue, delegationsActive,
 *                  delegationsNeedingUser, approvalsPending,
 *                  totalNeedsUser },
 *        items: [{kind, id, title, status, dueAt, needsUser,
 *                 overdue, detail?}],
 *        sections: { reminders, delegations, approvals },
 *        excludedSections: [{section, reason}] }
 *
 * Aggregates owner-scoped due items: pending reminders due within
 * the window (overdue always), non-terminal delegations, and
 * pending approvals. Identity is credential-derived (in-handler
 * `elx_` verification, AGENTS 4.3). When `x-eluvix-manifest` is
 * presented, sections whose source (`reminders` / `delegation` /
 * `approvals`) is not granted by the manifest are withheld and
 * named in `excludedSections` — never fetched.
 */
export async function GET(req: Request) {
  const __brainProxy = await maybeProxyToEluvixBrain(req);
  if (__brainProxy) return __brainProxy;
  const auth = await requireSecretaryConsoleCaller(req);
  if (!auth.ok) return auth.response;
  const { caller, manifest } = auth;
  try {
    const url = new URL(req.url);
    const windowParam = url.searchParams.get('windowDays');
    const windowRaw = windowParam === null ? NaN : Number(windowParam);
    const windowDays =
      Number.isFinite(windowRaw) && windowRaw >= 0 ? windowRaw : undefined;

    const granted = manifest
      ? new Set(manifest.readableSources.map((s) => s.source))
      : null;
    const excludedSections: Array<{ section: string; reason: string }> = [];
    // Credential grants first (the scopes each dedicated route
    // requires), then intersect with any presented manifest.
    const credentialScopes: Record<string, string> = {
      reminders: 'reminders',
      delegations: 'delegate',
      approvals: 'domain-write',
    };
    const sectionGranted = (section: string, source: string): boolean => {
      if (!callerHasScope(caller, credentialScopes[section])) {
        excludedSections.push({ section, reason: 'scope_not_granted' });
        return false;
      }
      if (!granted || granted.has(source)) return true;
      excludedSections.push({ section, reason: 'source_not_granted' });
      return false;
    };

    const reminders = sectionGranted('reminders', 'reminders')
      ? calendarService().listReminders(caller.userId, {
          status: 'pending',
          limit: 100,
        })
      : [];
    let delegations: Delegation[] = [];
    if (sectionGranted('delegations', 'delegation')) {
      try {
        delegations = await delegationService().listDelegations(caller.userId, 50, {
          statuses: ['queued', 'running', 'in_review', 'blocked'],
        });
      } catch (err) {
        // Delegation backend unreachable degrades that section only;
        // the board still answers for reminders/approvals.
        console.error('[Secretary] commitments delegations failed:', err);
        excludedSections.push({ section: 'delegations', reason: 'unavailable' });
      }
    }
    const approvals = sectionGranted('approvals', 'approvals')
      ? approvalService().listApprovals(caller.userId, 'pending', 50)
      : [];

    const board = buildCommitmentsBoard({
      ownerId: caller.userId,
      reminders,
      delegations,
      approvals,
      excludedSections,
      windowDays,
    });
    return NextResponse.json(board, {
      headers: manifest
        ? { 'x-eluvix-manifest': manifest.id, 'x-eluvix-scope': manifest.scope }
        : undefined,
    });
  } catch (err) {
    return consoleErrorResponse(err);
  }
}
