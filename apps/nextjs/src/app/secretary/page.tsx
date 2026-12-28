'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AuditPanel,
  AutonomyMatrixPanel,
  CommitmentsPanel,
  DebriefPanel,
  ForgetPanel,
  ManifestPanel,
  MemoryBrowserPanel,
  PromotionQueuePanel,
  SecretaryChatPanel,
  type ConsoleManifest,
} from '@/components/secretary/console-panels';

const CONSOLE_TABS = [
  ['overview', 'Overview'],
  ['memory', 'Memory'],
  ['promotions', 'Promotions & Debrief'],
  ['scope', 'Scope & Autonomy'],
  ['commitments', 'Commitments'],
  ['audit', 'Audit'],
  ['chat', 'Chat'],
  ['forget', 'Forget'],
] as const;
type ConsoleTab = (typeof CONSOLE_TABS)[number][0];
import {
  SECRETARY_SCOPE_IDS,
  type SecretaryAutonomyMode,
} from '@eluvixos/router-core/secretary-types';

interface BriefingSection {
  id: string;
  status: string;
  headline: string;
  items: string[];
  needsUser?: string[];
}

interface BriefingData {
  manifestId?: string;
  scope?: string;
  excludedSections?: Array<{ section: string; reason: string }>;
  generatedAt: string;
  persona: string;
  enabled: boolean;
  nextScheduledAt: string | null;
  spokenSummary: string;
  debriefFooter?: string | null;
  needsUser: string[];
  sections: BriefingSection[];
}

interface ApprovalItem {
  id: string;
  kind: string;
  title: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  status: string;
  channel?: string;
  expiresAt: string;
  createdAt: string;
}

interface DelegationItem {
  id: string;
  persona: string | null;
  title: string;
  repo?: string;
  status: string;
  needsUser?: boolean;
}

interface CalendarEventItem {
  id: string;
  title: string;
  startsAt: string;
  endsAt?: string;
  location?: string;
  externalSource?: string;
}

interface CalendarConflictItem {
  eventA: CalendarEventItem;
  eventB: CalendarEventItem;
  overlapStart: string;
  overlapEnd: string;
  overlapMinutes: number;
}

interface FreeSlotItem {
  startsAt: string;
  endsAt: string;
  durationMinutes: number;
  label: string;
}

interface ReminderItem {
  id: string;
  title: string;
  dueAt: string;
  status: string;
  recurrence?: string;
  snoozedUntil?: string;
}

interface ManifestView {
  id: string;
  scope: string;
  modelCeiling: string;
  expiresAt: string;
  budget: { maxToolCalls: number };
  autonomyPerTask: Record<string, SecretaryAutonomyMode>;
}

interface EpisodicItem {
  id: string;
  scope: string;
  source: string;
  text: string;
  capturedAt: string;
  score?: number;
}

interface SemanticItem {
  id: string;
  scope: string;
  subject: string;
  predicate: string;
  object: string;
  effectiveConfidence: number;
  decayed: boolean;
  status: string;
}

interface ProceduralItem {
  id: string;
  scope: string;
  ruleKey: string;
  ruleText: string;
  version: number;
  status: string;
  conflictWith: string | null;
}

interface DebriefItemView {
  id: string;
  scope: string;
  kind: string;
  question: string;
  proposedGuess: string | null;
  status: string;
  scheduledFor: string | null;
}

const VOICE_KINDS = new Set(['file-issue', 'run-report', 'delegate-work', 'reminder-complete']);

export default function SecretaryConsolePage() {
  const [browserTz] = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  });

  // Core data
  const [briefing, setBriefing] = useState<BriefingData | null>(null);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [delegations, setDelegations] = useState<DelegationItem[]>([]);
  const [events, setEvents] = useState<CalendarEventItem[]>([]);
  const [conflicts, setConflicts] = useState<CalendarConflictItem[]>([]);
  const [freeSlots, setFreeSlots] = useState<FreeSlotItem[]>([]);
  const [reminders, setReminders] = useState<ReminderItem[]>([]);

  // Phase 1a / 1c Scope Manifest & Autonomy
  const [selectedScope, setSelectedScope] = useState<string>('personal');
  const [activeManifest, setActiveManifest] = useState<ManifestView | null>(null);
  const [manifestToolCounts, setManifestToolCounts] = useState<Record<string, number>>({});
  const [manifestNotices, setManifestNotices] = useState<string[]>([]);
  const [autonomy, setAutonomy] = useState<Record<string, SecretaryAutonomyMode>>({
    delegate_create: 'prepare-and-tap',
    calendar_create_event: 'prepare-and-tap',
    reminders_create: 'prepare-and-tap',
  });

  // Phase 1b Memory Core & Debrief
  const [memoryTab, setMemoryTab] = useState<'episodic' | 'semantic' | 'procedural'>('semantic');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [fts5Enabled, setFts5Enabled] = useState<boolean>(false);
  const [episodic, setEpisodic] = useState<EpisodicItem[]>([]);
  const [semantic, setSemantic] = useState<SemanticItem[]>([]);
  const [procedural, setProcedural] = useState<ProceduralItem[]>([]);
  const [forgetInput, setForgetInput] = useState('');
  const [forgetProof, setForgetProof] = useState<string>('');
  const [debriefItems, setDebriefItems] = useState<DebriefItemView[]>([]);
  const [debriefResolution, setDebriefResolution] = useState('');

  // Scoped Quick-Chat
  const [chatInput, setChatInput] = useState('');
  const [chatReply, setChatReply] = useState<string>('');
  const [chatMeta, setChatMeta] = useState<{ manifest?: string; scope?: string; model?: string; stopAndAsk?: string } | null>(null);

  // UI state
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [tab, setTab] = useState<ConsoleTab>('overview');
  const [manifest, setManifest] = useState<ConsoleManifest | null>(null);
  const panelProps = {
    manifest,
    notify: (msg: string) => { setStatusMsg(msg); setErrorMsg(''); },
    fail: (msg: string) => setErrorMsg(msg),
  };

  // Forms
  const [evTitle, setEvTitle] = useState('');
  const [evStart, setEvStart] = useState('');
  const [evEnd, setEvEnd] = useState('');
  const [remTitle, setRemTitle] = useState('');
  const [remDue, setRemDue] = useState('');
  const [remRecurrence, setRemRecurrence] = useState('');
  const [delPersona, setDelPersona] = useState<'coder' | 'designer'>('coder');
  const [delTitle, setDelTitle] = useState('');
  const [delBody, setDelBody] = useState('');

  const manifestHeaders = useCallback((): Record<string, string> => {
    return activeManifest ? { 'x-eluvix-manifest': activeManifest.id } : {};
  }, [activeManifest]);

  const refreshMemoryAndDebrief = useCallback(async (queryOverride?: string) => {
    const q = queryOverride !== undefined ? queryOverride : memoryQuery;
    const headers = manifestHeaders();
    const scopeParam = encodeURIComponent(activeManifest?.scope || selectedScope);
    const [mRes, dRes] = await Promise.all([
      fetch(`/api/v1/secretary/memory?scope=${scopeParam}&q=${encodeURIComponent(q)}&limit=40`, { headers }),
      fetch(`/api/v1/secretary/debrief?scope=${scopeParam}&idleMinutes=10`, { headers }),
    ]);
    if (mRes.ok) {
      const mj = await mRes.json();
      setFts5Enabled(Boolean(mj.fts5));
      setEpisodic(mj.episodic ?? []);
      setSemantic(mj.semantic ?? []);
      setProcedural(mj.procedural ?? []);
    }
    if (dRes.ok) {
      const dj = await dRes.json();
      setDebriefItems(dj.items ?? []);
    }
  }, [activeManifest, manifestHeaders, memoryQuery, selectedScope]);

  const refreshAll = useCallback(async (commitBriefing = false) => {
    try {
      const headers = manifestHeaders();
      const bUrl = commitBriefing
        ? `/api/v1/briefing?tz=${encodeURIComponent(browserTz)}`
        : `/api/v1/briefing?peek=1&tz=${encodeURIComponent(browserTz)}`;
      const cUrl = `/api/v1/calendar?includeConflicts=1&freeSlotMinutes=30&tz=${encodeURIComponent(browserTz)}`;
      const [bRes, aRes, dRes, cRes, rRes, mfRes] = await Promise.all([
        fetch(bUrl, { headers }),
        fetch('/api/v1/approvals'),
        fetch('/api/v1/delegate'),
        fetch(cUrl),
        fetch('/api/v1/reminders'),
        fetch('/api/v1/secretary/manifests?activeOnly=1&limit=10'),
      ]);
      if (bRes.ok) setBriefing(await bRes.json());
      if (aRes.ok) setApprovals((await aRes.json()).approvals ?? []);
      if (dRes.ok) setDelegations((await dRes.json()).delegations ?? []);
      if (cRes.ok) {
        const cj = await cRes.json();
        setEvents(cj.events ?? []);
        setConflicts(cj.conflicts ?? []);
        setFreeSlots(cj.freeSlots ?? []);
      }
      if (rRes.ok) setReminders((await rRes.json()).reminders ?? []);
      if (mfRes.ok) {
        const mfj = await mfRes.json();
        const found = activeManifest
          ? (mfj.manifests ?? []).find((m: any) => m.manifest?.id === activeManifest.id)
          : (mfj.manifests ?? [])[0];
        if (found) {
          setActiveManifest(found.manifest);
          setManifestToolCounts(found.toolCallCounts ?? {});
          setSelectedScope(found.manifest.scope);
        }
      }
      await refreshMemoryAndDebrief();
      setErrorMsg('');
      if (commitBriefing) setStatusMsg('Briefing report window committed.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load Secretary console data.');
    }
  }, [activeManifest, browserTz, manifestHeaders, refreshMemoryAndDebrief]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshAll(false);
    }, 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleMintOrSwitchScope = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/secretary/manifests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: selectedScope,
          autonomyPerTask: autonomy,
          ...(activeManifest ? { switchFromManifestId: activeManifest.id } : {}),
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Manifest mint failed (HTTP ${res.status}).`);
        return;
      }
      setActiveManifest(j.manifest);
      setManifestToolCounts({});
      setManifestNotices(Array.isArray(j.notices) ? j.notices : []);
      setStatusMsg(`Active scope switched to "${j.manifest.scope}" (${j.manifest.modelCeiling}).`);
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleCloseManifest = async () => {
    if (!activeManifest) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch(`/api/v1/secretary/manifests/${encodeURIComponent(activeManifest.id)}/close`, {
        method: 'POST',
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setErrorMsg(j?.error?.message || 'Failed to close manifest.');
        return;
      }
      setActiveManifest(null);
      setManifestToolCounts({});
      setManifestNotices([]);
      setStatusMsg('Scope manifest closed.');
    } finally {
      setBusy(false);
    }
  };

  const handleMaintenanceTick = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/secretary/tick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idleMinutes: 10 }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Maintenance tick failed (HTTP ${res.status}).`);
        return;
      }
      setStatusMsg(
        `Tick ok — briefing:${j.briefing?.delivered ? 'delivered' : j.briefing?.reason || 'skipped'}, ` +
          `debrief:${j.debrief?.surfaced ? 'surfaced' : j.debrief?.reason || 'none'}, ` +
          `retention:${j.retention?.ran ? `deleted ${j.retention.deletedEpisodic}` : j.retention?.reason || 'skipped'}`
      );
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleQuickChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim()) return;
    setBusy(true);
    setErrorMsg('');
    setChatMeta(null);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-eluvix-persona': 'secretary',
        ...(activeManifest ? { 'x-eluvix-manifest': activeManifest.id } : { 'x-eluvix-scope': selectedScope }),
      };
      const res = await fetch('/api/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: chatInput.trim() }],
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setChatReply('');
        setChatMeta({ stopAndAsk: j?.secretary?.code || j?.error?.code });
        setErrorMsg(j?.error?.message || `Chat failed (HTTP ${res.status}).`);
        return;
      }
      setChatReply(String(j?.choices?.[0]?.message?.content || ''));
      setChatMeta({
        manifest: res.headers.get('x-eluvix-manifest') || undefined,
        scope: res.headers.get('x-eluvix-scope') || undefined,
        model: res.headers.get('x-eluvix-model') || j?.model || undefined,
      });
      setChatInput('');
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleMemoryDecision = async (kind: 'semantic' | 'procedural', id: string, decision: 'approve' | 'reject') => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/secretary/memory/promotions/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...manifestHeaders() },
        body: JSON.stringify({ kind, decisions: [{ id, decision }] }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Decision failed (HTTP ${res.status}).`);
        return;
      }
      setStatusMsg(`${kind} item ${id} ${decision}d via tap.`);
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleMemoryExtractAction = async (action: 'extract' | 'retention' | 'export') => {
    setBusy(true);
    setErrorMsg('');
    try {
      const scope = activeManifest?.scope || selectedScope;
      const res = await fetch('/api/v1/secretary/memory/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...manifestHeaders() },
        body: JSON.stringify({ scope, action }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Action "${action}" failed (HTTP ${res.status}).`);
        return;
      }
      if (action === 'export') {
        const blob = new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `eluvix-secretary-${scope}-export.json`;
        a.click();
        URL.revokeObjectURL(url);
        setStatusMsg(`Exported "${scope}" memory JSON${j.truncated ? ' (truncated)' : ''}.`);
      } else if (action === 'retention') {
        setStatusMsg(`Retention ran for "${scope}": deleted ${j.episodicDeleted ?? j.deletedEpisodic ?? 0} episodic record(s).`);
      } else {
        setStatusMsg(`Extracted ${j.createdCandidates ?? 0} candidate(s) for "${scope}".`);
      }
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleForget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forgetInput.trim()) return;
    setBusy(true);
    setErrorMsg('');
    setForgetProof('');
    try {
      const res = await fetch('/api/v1/secretary/memory/forget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...manifestHeaders() },
        body: JSON.stringify({
          scope: activeManifest?.scope || selectedScope,
          query: forgetInput.trim(),
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Forget failed (HTTP ${res.status}).`);
        return;
      }
      setForgetProof(
        `Deleted across stores: ${JSON.stringify(j.deleted ?? {})} · verifiedRemaining=${j.verifiedRemaining ?? 0}`
      );
      setForgetInput('');
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleDebriefResolve = async (
    item: DebriefItemView,
    opts: { approveGuess?: boolean; dismiss?: boolean }
  ) => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/secretary/debrief/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...manifestHeaders() },
        body: JSON.stringify({
          id: item.id,
          resolution: opts.dismiss ? 'Dismissed' : debriefResolution.trim() || item.proposedGuess || 'Confirmed',
          approveGuess: opts.approveGuess === true,
          dismiss: opts.dismiss === true,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Debrief resolve failed (HTTP ${res.status}).`);
        return;
      }
      setDebriefResolution('');
      setStatusMsg(`Debrief ${item.id} ${opts.dismiss ? 'dismissed' : 'resolved'}.`);
      await refreshMemoryAndDebrief();
    } finally {
      setBusy(false);
    }
  };

  const handleDebriefDefer = async (item: DebriefItemView, deferMinutes: number) => {
    setBusy(true);
    try {
      const res = await fetch('/api/v1/secretary/debrief', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...manifestHeaders() },
        body: JSON.stringify({ action: 'schedule', id: item.id, deferMinutes }),
      });
      if (res.ok) {
        setStatusMsg(`Debrief ${item.id} deferred ${deferMinutes}m.`);
        await refreshMemoryAndDebrief();
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePlayBriefing = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/briefing/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...manifestHeaders() },
        body: JSON.stringify({ peek: true, timezone: browserTz }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setErrorMsg(j?.error?.message || `Audio briefing unavailable (HTTP ${res.status}).`);
        return;
      }
      const blob = await res.blob();
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      setAudioUrl(URL.createObjectURL(blob));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Audio playback failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDecideApproval = async (item: ApprovalItem, decision: 'approved' | 'rejected') => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch(`/api/v1/approvals/${encodeURIComponent(item.id)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, channel: 'tap', payloadHash: item.payloadHash }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Decision failed (HTTP ${res.status}).`);
        return;
      }
      setStatusMsg(`Approval ${item.id} marked ${j.status || decision}.`);
      await refreshAll(false);
    } finally {
      setBusy(false);
    }
  };

  const handleSyncCalendar = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/calendar/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction: 'bidirectional' }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Calendar sync failed (HTTP ${res.status}).`);
        return;
      }
      setStatusMsg(`Calendar synced (${j.direction}).`);
      await refreshAll(false);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evTitle.trim() || !evStart) return;
    const res = await fetch('/api/v1/calendar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: evTitle.trim(),
        startsAt: new Date(evStart).toISOString(),
        ...(evEnd ? { endsAt: new Date(evEnd).toISOString() } : {}),
      }),
    });
    if (res.ok) {
      setEvTitle('');
      setEvStart('');
      setEvEnd('');
      await refreshAll(false);
    } else {
      const j = await res.json().catch(() => ({}));
      setErrorMsg(j?.error?.message || 'Could not create event.');
    }
  };

  const handleDeleteEvent = async (id: string) => {
    const res = await fetch(`/api/v1/calendar/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) await refreshAll(false);
  };

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remTitle.trim() || !remDue) return;
    const res = await fetch('/api/v1/reminders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: remTitle.trim(),
        dueAt: new Date(remDue).toISOString(),
        ...(remRecurrence ? { recurrence: remRecurrence } : {}),
      }),
    });
    if (res.ok) {
      setRemTitle('');
      setRemDue('');
      setRemRecurrence('');
      await refreshAll(false);
    } else {
      const j = await res.json().catch(() => ({}));
      setErrorMsg(j?.error?.message || 'Could not create reminder.');
    }
  };

  const handleReminderAction = async (id: string, body: Record<string, unknown>) => {
    const res = await fetch(`/api/v1/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) await refreshAll(false);
  };

  const handleDeleteReminder = async (id: string) => {
    const res = await fetch(`/api/v1/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) await refreshAll(false);
  };

  const handleDelegate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!delTitle.trim() || !delBody.trim()) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/delegate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ persona: delPersona, title: delTitle.trim(), body: delBody.trim() }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(j?.error?.message || `Delegation failed (HTTP ${res.status}).`);
        return;
      }
      setDelTitle('');
      setDelBody('');
      setStatusMsg(`Delegated ${j.id} to ${delPersona}.`);
      await refreshAll(false);
    } finally {
      setBusy(false);
    }
  };

  const totalCallsUsed = Object.values(manifestToolCounts).reduce((a, b) => a + b, 0);
  const conflictEventIds = new Set(conflicts.flatMap((c) => [c.eventA.id, c.eventB.id]));
  const openDebriefs = debriefItems.filter((d) => d.status === 'open' || d.status === 'scheduled');
  const currentDebrief = openDebriefs[0] ?? null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold text-indigo-300 flex items-center gap-2">
              <span>🎙️</span> Secretary Console
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              Visible brain: memory, promotions, debriefs, scope manifests, autonomy, commitments, audit &amp; chat — plus briefings (`?peek=1`), tap-to-approve, delegations, smart calendar &amp; CalDAV sync · TZ: <span className="font-mono text-slate-300">{browserTz}</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/editor" className="px-3 py-1.5 text-xs rounded-sm border border-slate-700 bg-slate-900 hover:bg-slate-800">
              Visual Editor
            </Link>
            <Link href="/configurator" className="px-3 py-1.5 text-xs rounded-sm border border-slate-700 bg-slate-900 hover:bg-slate-800">
              API Keys
            </Link>
            <button
              onClick={() => void refreshAll(false)}
              className="px-3 py-1.5 text-xs rounded-sm border border-slate-700 bg-slate-900 hover:bg-slate-800"
            >
              Refresh (Peek)
            </button>
          </div>
        </header>

        {errorMsg && (
          <div className="p-3 rounded-sm border border-rose-500/50 bg-rose-950/40 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}
        {statusMsg && (
          <div className="p-3 rounded-sm border border-emerald-500/40 bg-emerald-950/30 text-xs text-emerald-200">
            {statusMsg}
          </div>
        )}

        <nav className="flex flex-wrap gap-1.5" aria-label="Secretary console">
          {CONSOLE_TABS.map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 text-xs rounded-sm border ${tab === id ? 'border-indigo-400 bg-indigo-950 text-indigo-100' : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'}`}
            >
              {label}
            </button>
          ))}
          {manifest && (
            <span className="px-2 py-1.5 text-[11px] font-mono text-sky-300">
              manifest: {manifest.scope} · ceiling {manifest.modelCeiling}
            </span>
          )}
        </nav>

        {tab === 'memory' && <MemoryBrowserPanel {...panelProps} />}
        {tab === 'promotions' && (
          <div className="space-y-6">
            <PromotionQueuePanel {...panelProps} />
            <DebriefPanel {...panelProps} />
          </div>
        )}
        {tab === 'scope' && (
          <div className="space-y-6">
            <ManifestPanel {...panelProps} setManifest={setManifest} />
            <AutonomyMatrixPanel {...panelProps} />
          </div>
        )}
        {tab === 'commitments' && <CommitmentsPanel {...panelProps} />}
        {tab === 'audit' && <AuditPanel {...panelProps} />}
        {tab === 'chat' && <SecretaryChatPanel {...panelProps} />}
        {tab === 'forget' && <ForgetPanel {...panelProps} />}

        {tab === 'overview' && (
        <>
        {/* Scope Manifest & Phase 1c Per-Task Autonomy Bar */}
        <section className="rounded-lg border border-sky-500/30 bg-slate-900/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-sky-300">Scope Manifest &amp; Autonomy</h2>
              {activeManifest ? (
                <>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-sky-500/20 text-sky-200 border border-sky-500/40">
                    {activeManifest.scope} · {activeManifest.modelCeiling}
                  </span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-slate-800 text-slate-300">
                    tools {totalCallsUsed}/{activeManifest.budget.maxToolCalls}
                  </span>
                </>
              ) : (
                <span className="text-[10px] font-mono text-slate-400">no active manifest</span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                value={selectedScope}
                onChange={(e) => setSelectedScope(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs font-mono"
              >
                {SECRETARY_SCOPE_IDS.map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
              <button
                disabled={busy}
                onClick={() => void handleMintOrSwitchScope()}
                className="px-2.5 py-1 text-xs rounded-sm bg-sky-600 hover:bg-sky-500 disabled:opacity-50"
              >
                {activeManifest ? 'Switch Scope' : 'Mint Manifest'}
              </button>
              {activeManifest && (
                <button
                  disabled={busy}
                  onClick={() => void handleCloseManifest()}
                  className="px-2.5 py-1 text-xs rounded-sm border border-slate-700 text-slate-300 hover:bg-slate-800"
                >
                  Close
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
            {(['delegate_create', 'calendar_create_event', 'reminders_create'] as const).map((toolKey) => (
              <label key={toolKey} className="flex items-center justify-between gap-2 bg-slate-950/60 border border-slate-800 rounded-sm px-2.5 py-1.5">
                <span className="font-mono text-slate-300">{toolKey}</span>
                <select
                  value={autonomy[toolKey] || 'prepare-and-tap'}
                  onChange={(e) =>
                    setAutonomy((prev) => ({
                      ...prev,
                      [toolKey]: e.target.value as SecretaryAutonomyMode,
                    }))
                  }
                  className="bg-slate-900 border border-slate-700 rounded-sm px-1.5 py-0.5 text-[10px] font-mono"
                >
                  <option value="prepare-and-tap">prepare-and-tap</option>
                  <option value="autonomous">autonomous</option>
                  <option value="read-only">read-only</option>
                </select>
              </label>
            ))}
          </div>

          {manifestNotices.length > 0 && (
            <div className="text-[11px] font-mono text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded-sm p-2">
              Notices: {manifestNotices.join(' · ')}
            </div>
          )}
        </section>

        {/* Executive Briefing */}
        <section className="rounded-lg border border-indigo-500/30 bg-slate-900/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-indigo-300">Executive Briefing</h2>
            <div className="flex flex-wrap gap-2">
              <button
                disabled={busy}
                onClick={() => void handlePlayBriefing()}
                className="px-2.5 py-1 text-xs rounded-sm bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50"
              >
                ▶ Play Spoken Briefing
              </button>
              <button
                disabled={busy}
                onClick={() => void refreshAll(true)}
                className="px-2.5 py-1 text-xs rounded-sm border border-indigo-400/50 text-indigo-200 hover:bg-indigo-950"
              >
                Commit Report Window
              </button>
              <button
                disabled={busy}
                onClick={() => void handleMaintenanceTick()}
                className="px-2.5 py-1 text-xs rounded-sm border border-slate-700 bg-slate-800 hover:bg-slate-700"
              >
                Run Maintenance Tick
              </button>
            </div>
          </div>
          {audioUrl && <audio controls autoPlay src={audioUrl} className="w-full h-9" />}
          <p className="text-sm text-slate-200 bg-slate-950/60 border border-slate-800 rounded-sm p-3">
            {briefing?.spokenSummary || 'Loading briefing…'}
          </p>
          {briefing?.debriefFooter && (
            <div className="text-xs text-amber-200 bg-amber-950/30 border border-amber-500/30 rounded-sm p-2.5">
              Debrief Backlog: {briefing.debriefFooter}
            </div>
          )}
          {briefing?.excludedSections && briefing.excludedSections.length > 0 && (
            <div className="flex flex-wrap gap-1.5 text-[10px] font-mono text-slate-400">
              <span>Excluded by scope:</span>
              {briefing.excludedSections.map((ex, i) => (
                <span key={i} className="px-1.5 py-0.5 rounded-sm bg-slate-800 text-slate-300">
                  {ex.section} ({ex.reason})
                </span>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            {(briefing?.sections ?? []).map((s) => (
              <div key={s.id} className="rounded-sm border border-slate-800 bg-slate-950/50 p-3">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px] font-mono uppercase text-indigo-300">{s.id}</span>
                  <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded-sm ${s.status === 'ok' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
                    {s.status}
                  </span>
                </div>
                <div className="text-xs text-slate-200 mb-1.5">{s.headline}</div>
                {s.items.slice(0, 4).map((it, idx) => (
                  <div key={idx} className="text-[11px] text-slate-400 truncate">• {it}</div>
                ))}
              </div>
            ))}
          </div>
        </section>

        {/* Scoped Secretary Quick-Chat */}
        <section className="rounded-lg border border-teal-500/30 bg-slate-900/70 p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-teal-300">Scoped Secretary Quick-Chat</h2>
            <span className="text-[10px] font-mono text-slate-400">
              {activeManifest ? `manifest ${activeManifest.id.slice(0, 12)}…` : `scope ${selectedScope}`}
            </span>
          </div>
          <form onSubmit={handleQuickChat} className="flex gap-2">
            <input
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              placeholder="Ask Secretary (e.g. find me a free 30m slot tomorrow or check due reminders)…"
              className="flex-1 bg-slate-950 border border-slate-700 rounded-sm px-3 py-1.5 text-xs"
            />
            <button type="submit" disabled={busy} className="px-3 py-1.5 text-xs rounded-sm bg-teal-600 hover:bg-teal-500 disabled:opacity-50">
              Send
            </button>
          </form>
          {chatMeta && (
            <div className="flex flex-wrap gap-2 text-[10px] font-mono text-slate-400">
              {chatMeta.scope && <span className="px-1.5 py-0.5 bg-slate-800 rounded-sm">scope:{chatMeta.scope}</span>}
              {chatMeta.model && <span className="px-1.5 py-0.5 bg-slate-800 rounded-sm">model:{chatMeta.model}</span>}
              {chatMeta.manifest && <span className="px-1.5 py-0.5 bg-slate-800 rounded-sm">manifest:{chatMeta.manifest.slice(0, 12)}</span>}
              {chatMeta.stopAndAsk && (
                <button
                  type="button"
                  onClick={() => void handleMintOrSwitchScope()}
                  className="px-1.5 py-0.5 bg-amber-600/30 border border-amber-500/40 text-amber-200 rounded-sm"
                >
                  Stop &amp; Ask: {chatMeta.stopAndAsk} (Retry Mint)
                </button>
              )}
            </div>
          )}
          {chatReply && (
            <div className="text-xs text-slate-200 bg-slate-950/60 border border-slate-800 rounded-sm p-3 whitespace-pre-wrap">
              {chatReply}
            </div>
          )}
        </section>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Memory Core (Episodic / Semantic / Procedural) & Forget-on-Word */}
          <section className="rounded-lg border border-fuchsia-500/30 bg-slate-900/70 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-fuchsia-300">
                Memory Core <span className="text-[10px] font-mono text-slate-400">({fts5Enabled ? 'FTS5' : 'overlap'})</span>
              </h2>
              <div className="flex gap-1">
                {(['semantic', 'procedural', 'episodic'] as const).map((tab) => (
                  <button
                    key={tab}
                    onClick={() => setMemoryTab(tab)}
                    className={`px-2 py-0.5 text-[10px] font-mono rounded-sm border ${
                      memoryTab === tab
                        ? 'border-fuchsia-400 bg-fuchsia-500/20 text-fuchsia-200'
                        : 'border-slate-700 bg-slate-950 text-slate-400'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              <button disabled={busy} onClick={() => void handleMemoryExtractAction('extract')} className="px-2 py-1 text-[10px] rounded-sm bg-slate-800 hover:bg-slate-700">
                Extract Candidates
              </button>
              <button disabled={busy} onClick={() => void handleMemoryExtractAction('retention')} className="px-2 py-1 text-[10px] rounded-sm bg-slate-800 hover:bg-slate-700">
                Run Retention
              </button>
              <button disabled={busy} onClick={() => void handleMemoryExtractAction('export')} className="px-2 py-1 text-[10px] rounded-sm bg-slate-800 hover:bg-slate-700">
                Export Scope JSON
              </button>
            </div>

            {memoryTab === 'episodic' && (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    value={memoryQuery}
                    onChange={(e) => setMemoryQuery(e.target.value)}
                    placeholder="Search episodic memory…"
                    className="flex-1 bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
                  />
                  <button onClick={() => void refreshMemoryAndDebrief(memoryQuery)} className="px-2.5 py-1 text-xs rounded-sm bg-fuchsia-700 hover:bg-fuchsia-600">
                    Search
                  </button>
                </div>
                <div className="space-y-1.5 max-h-44 overflow-y-auto">
                  {episodic.length === 0 ? (
                    <p className="text-xs text-slate-400">No episodic memories in this scope.</p>
                  ) : episodic.map((ep) => (
                    <div key={ep.id} className="p-2 rounded-sm border border-slate-800 bg-slate-950/60 text-xs">
                      <div className="text-[10px] font-mono text-slate-400 mb-0.5">{ep.source} · {new Date(ep.capturedAt).toLocaleString()}</div>
                      <div className="text-slate-200 line-clamp-2">{ep.text}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {memoryTab === 'semantic' && (
              <div className="space-y-1.5 max-h-52 overflow-y-auto">
                {semantic.length === 0 ? (
                  <p className="text-xs text-slate-400">No semantic facts or candidates in this scope.</p>
                ) : semantic.map((f) => (
                  <div key={f.id} className="p-2 rounded-sm border border-slate-800 bg-slate-950/60 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-fuchsia-200">{f.subject} · {f.predicate} · {f.object}</span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-slate-800">
                        {f.status}{f.decayed ? ' · decayed' : ''}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                      <span>conf {(f.effectiveConfidence * 100).toFixed(0)}%</span>
                      {f.status === 'candidate' && (
                        <div className="flex gap-1.5">
                          <button disabled={busy} onClick={() => void handleMemoryDecision('semantic', f.id, 'approve')} className="px-2 py-0.5 rounded-sm bg-emerald-700 hover:bg-emerald-600 text-white">
                            Approve (Tap)
                          </button>
                          <button disabled={busy} onClick={() => void handleMemoryDecision('semantic', f.id, 'reject')} className="px-2 py-0.5 rounded-sm bg-rose-800 hover:bg-rose-700 text-white">
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {memoryTab === 'procedural' && (
              <div className="space-y-1.5 max-h-52 overflow-y-auto">
                {procedural.length === 0 ? (
                  <p className="text-xs text-slate-400">No procedural rules in this scope.</p>
                ) : procedural.map((r) => (
                  <div key={r.id} className="p-2 rounded-sm border border-slate-800 bg-slate-950/60 text-xs space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-fuchsia-200">{r.ruleKey} v{r.version}</span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-slate-800">{r.status}</span>
                    </div>
                    <div className="text-slate-300">{r.ruleText}</div>
                    {r.conflictWith && (
                      <div className="text-[10px] text-amber-300">Conflict with {r.conflictWith}</div>
                    )}
                    {r.status === 'candidate' && (
                      <div className="flex gap-1.5 pt-0.5">
                        <button disabled={busy} onClick={() => void handleMemoryDecision('procedural', r.id, 'approve')} className="px-2 py-0.5 text-[10px] rounded-sm bg-emerald-700 hover:bg-emerald-600 text-white">
                          Approve (Tap)
                        </button>
                        <button disabled={busy} onClick={() => void handleMemoryDecision('procedural', r.id, 'reject')} className="px-2 py-0.5 text-[10px] rounded-sm bg-rose-800 hover:bg-rose-700 text-white">
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <form onSubmit={handleForget} className="pt-2 border-t border-slate-800 flex gap-2">
              <input
                value={forgetInput}
                onChange={(e) => setForgetInput(e.target.value)}
                placeholder="Forget-on-word query (tap-only verifiable delete)…"
                className="flex-1 bg-slate-950 border border-rose-500/40 rounded-sm px-2 py-1 text-xs"
              />
              <button type="submit" disabled={busy} className="px-2.5 py-1 text-xs rounded-sm bg-rose-700 hover:bg-rose-600">
                Forget
              </button>
            </form>
            {forgetProof && (
              <div className="text-[10px] font-mono text-emerald-300 bg-emerald-950/30 border border-emerald-500/30 rounded-sm p-2">
                {forgetProof}
              </div>
            )}
          </section>

          {/* One-at-a-time Debrief Backlog Resolver */}
          <section className="rounded-lg border border-orange-500/30 bg-slate-900/70 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-orange-300">Debrief Backlog</h2>
              <span className="text-[10px] font-mono text-slate-400">{openDebriefs.length} open</span>
            </div>
            {!currentDebrief ? (
              <p className="text-xs text-slate-400">No open debrief questions right now.</p>
            ) : (
              <div className="p-3 rounded-sm border border-orange-500/30 bg-slate-950/60 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded-sm bg-orange-500/20 text-orange-200">
                    {currentDebrief.kind} · {currentDebrief.scope}
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">{currentDebrief.id}</span>
                </div>
                <div className="text-slate-100 font-medium">{currentDebrief.question}</div>
                {currentDebrief.proposedGuess && (
                  <div className="text-[11px] text-slate-300 bg-slate-900 border border-slate-800 rounded-sm p-2">
                    Proposed guess: <span className="text-orange-200">{currentDebrief.proposedGuess}</span>
                  </div>
                )}
                <input
                  value={debriefResolution}
                  onChange={(e) => setDebriefResolution(e.target.value)}
                  placeholder="Optional custom resolution note…"
                  className="w-full bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    disabled={busy}
                    onClick={() => void handleDebriefResolve(currentDebrief, { approveGuess: true })}
                    className="px-2.5 py-1 text-[11px] rounded-sm bg-emerald-700 hover:bg-emerald-600 text-white"
                  >
                    Confirm Guess &amp; Resolve
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => void handleDebriefResolve(currentDebrief, { approveGuess: false })}
                    className="px-2.5 py-1 text-[11px] rounded-sm bg-slate-700 hover:bg-slate-600 text-white"
                  >
                    Resolve
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => void handleDebriefDefer(currentDebrief, 60)}
                    className="px-2.5 py-1 text-[11px] rounded-sm border border-slate-700 text-slate-300 hover:bg-slate-800"
                  >
                    Defer 1h
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => void handleDebriefResolve(currentDebrief, { dismiss: true })}
                    className="px-2.5 py-1 text-[11px] rounded-sm bg-rose-800 hover:bg-rose-700 text-white"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Tap-to-Approve Queue */}
          <section className="rounded-lg border border-amber-500/30 bg-slate-900/70 p-4 space-y-3">
            <h2 className="text-sm font-semibold text-amber-300">Tap-to-Approve Queue</h2>
            {approvals.length === 0 ? (
              <p className="text-xs text-slate-400">No approvals recorded.</p>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {approvals.map((a) => (
                  <div key={a.id} className="p-3 rounded-sm border border-slate-800 bg-slate-950/60 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-100">{a.title}</span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-slate-800 text-amber-300">
                        {a.kind} · {a.status}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
                      <span>hash:{a.payloadHash.slice(0, 12)}</span>
                      <span>{VOICE_KINDS.has(a.kind) ? 'voice or tap' : 'TAP ONLY'}</span>
                    </div>
                    {a.status === 'pending' && (
                      <div className="flex gap-2 pt-1">
                        <button
                          disabled={busy}
                          onClick={() => void handleDecideApproval(a, 'approved')}
                          className="px-2.5 py-1 text-[11px] rounded-sm bg-emerald-600 hover:bg-emerald-500 text-white"
                        >
                          Approve (Tap)
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => void handleDecideApproval(a, 'rejected')}
                          className="px-2.5 py-1 text-[11px] rounded-sm bg-rose-700 hover:bg-rose-600 text-white"
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Multica Delegations */}
          <section className="rounded-lg border border-cyan-500/30 bg-slate-900/70 p-4 space-y-3">
            <h2 className="text-sm font-semibold text-cyan-300">Multica Delegations</h2>
            <form onSubmit={handleDelegate} className="grid grid-cols-1 gap-2 bg-slate-950/60 p-2.5 rounded-sm border border-slate-800">
              <div className="flex gap-2">
                <select
                  value={delPersona}
                  onChange={(e) => setDelPersona(e.target.value as 'coder' | 'designer')}
                  className="bg-slate-900 border border-slate-700 rounded-sm px-2 py-1 text-xs"
                >
                  <option value="coder">coder</option>
                  <option value="designer">designer</option>
                </select>
                <input
                  value={delTitle}
                  onChange={(e) => setDelTitle(e.target.value)}
                  placeholder="Task title"
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-sm px-2 py-1 text-xs"
                />
              </div>
              <div className="flex gap-2">
                <input
                  value={delBody}
                  onChange={(e) => setDelBody(e.target.value)}
                  placeholder="Brief / acceptance criteria"
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-sm px-2 py-1 text-xs"
                />
                <button type="submit" disabled={busy} className="px-3 py-1 text-xs rounded-sm bg-cyan-600 hover:bg-cyan-500">
                  Delegate
                </button>
              </div>
            </form>
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {delegations.map((d) => (
                <div key={d.id} className="flex items-center justify-between p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs">
                  <div>
                    <span className="font-mono text-cyan-300 mr-2">{d.id}</span>
                    <span>{d.title}</span>
                  </div>
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded-sm bg-slate-800">{d.status}</span>
                </div>
              ))}
            </div>
          </section>

          {/* Smart Calendar & CalDAV Sync */}
          <section className="rounded-lg border border-emerald-500/30 bg-slate-900/70 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-emerald-300">Calendar &amp; CalDAV Sync</h2>
              <button
                disabled={busy}
                onClick={() => void handleSyncCalendar()}
                className="px-2.5 py-1 text-xs rounded-sm border border-emerald-500/50 text-emerald-200 hover:bg-emerald-950"
              >
                Sync CalDAV / .ics Now
              </button>
            </div>
            {conflicts.length > 0 && (
              <div className="p-2 rounded-sm border border-amber-500/40 bg-amber-950/30 text-[11px] text-amber-200">
                {conflicts.length} conflict{conflicts.length === 1 ? '' : 's'}:{' '}
                {conflicts.slice(0, 2).map((c, i) => (
                  <span key={i}>{c.eventA.title} ↔ {c.eventB.title} ({c.overlapMinutes}m){i < Math.min(conflicts.length, 2) - 1 ? '; ' : ''}</span>
                ))}
              </div>
            )}
            {freeSlots.length > 0 && (
              <div className="text-[10px] font-mono text-emerald-300/90 bg-slate-950/50 border border-slate-800 rounded-sm p-2">
                Next free 30m slots: {freeSlots.slice(0, 3).map((s) => s.label).join(' · ')}
              </div>
            )}
            <form onSubmit={handleCreateEvent} className="flex flex-wrap gap-2">
              <input
                value={evTitle}
                onChange={(e) => setEvTitle(e.target.value)}
                placeholder="Event title"
                className="flex-1 min-w-[120px] bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <input
                type="datetime-local"
                value={evStart}
                onChange={(e) => setEvStart(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <input
                type="datetime-local"
                value={evEnd}
                onChange={(e) => setEvEnd(e.target.value)}
                title="Optional end time"
                className="bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <button type="submit" className="px-3 py-1 text-xs rounded-sm bg-emerald-600 hover:bg-emerald-500">
                Add
              </button>
            </form>
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {events.map((ev) => (
                <div key={ev.id} className="flex items-center justify-between gap-2 p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs">
                  <div>
                    <div className="text-slate-100 flex items-center gap-1.5">
                      <span>{ev.title}</span>
                      {conflictEventIds.has(ev.id) && (
                        <span className="text-[9px] font-mono px-1 py-0.5 rounded-sm bg-amber-500/20 text-amber-300 border border-amber-500/40">
                          CONFLICT
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] font-mono text-slate-400">
                      {new Date(ev.startsAt).toLocaleString()} {ev.externalSource ? `· ${ev.externalSource}` : ''}
                    </div>
                  </div>
                  <button
                    onClick={() => void handleDeleteEvent(ev.id)}
                    className="px-2 py-0.5 text-[10px] rounded-sm border border-slate-700 text-slate-400 hover:text-rose-300 hover:border-rose-500/50"
                  >
                    Delete
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* Reminders (Recurring + Snooze) */}
          <section className="rounded-lg border border-purple-500/30 bg-slate-900/70 p-4 space-y-3">
            <h2 className="text-sm font-semibold text-purple-300">Reminders (Recurring &amp; Snooze)</h2>
            <form onSubmit={handleCreateReminder} className="flex flex-wrap gap-2">
              <input
                value={remTitle}
                onChange={(e) => setRemTitle(e.target.value)}
                placeholder="Reminder title"
                className="flex-1 min-w-[130px] bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <input
                type="datetime-local"
                value={remDue}
                onChange={(e) => setRemDue(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <select
                value={remRecurrence}
                onChange={(e) => setRemRecurrence(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              >
                <option value="">one-shot</option>
                <option value="daily">daily</option>
                <option value="weekdays">weekdays</option>
                <option value="weekly">weekly</option>
                <option value="monthly">monthly</option>
              </select>
              <button type="submit" className="px-3 py-1 text-xs rounded-sm bg-purple-600 hover:bg-purple-500">
                Add
              </button>
            </form>
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {reminders.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs">
                  <div>
                    <div className="text-slate-100">
                      {r.title}{' '}
                      {r.recurrence && <span className="text-[10px] font-mono text-purple-300">({r.recurrence})</span>}
                    </div>
                    <div className="text-[10px] font-mono text-slate-400">
                      due {new Date(r.dueAt).toLocaleString()} · {r.status}
                      {r.snoozedUntil ? ` · snoozed until ${new Date(r.snoozedUntil).toLocaleTimeString()}` : ''}
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    {r.status === 'pending' && (
                      <>
                        <button
                          onClick={() => void handleReminderAction(r.id, { action: 'complete' })}
                          className="px-2 py-0.5 text-[10px] rounded-sm bg-emerald-700 hover:bg-emerald-600"
                        >
                          Complete
                        </button>
                        <button
                          onClick={() => void handleReminderAction(r.id, { action: 'snooze', minutes: 15 })}
                          className="px-2 py-0.5 text-[10px] rounded-sm bg-slate-700 hover:bg-slate-600"
                        >
                          15m
                        </button>
                        <button
                          onClick={() => void handleReminderAction(r.id, { action: 'snooze', minutes: 60 })}
                          className="px-2 py-0.5 text-[10px] rounded-sm bg-slate-700 hover:bg-slate-600"
                        >
                          1h
                        </button>
                      </>
                    )}
                    <button
                      onClick={() => void handleDeleteReminder(r.id)}
                      className="px-2 py-0.5 text-[10px] rounded-sm border border-slate-700 text-slate-400 hover:text-rose-300 hover:border-rose-500/50"
                    >
                      Del
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
        </>
        )}
      </div>
    </div>
  );
}
