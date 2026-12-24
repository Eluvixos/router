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

interface BriefingSection {
  id: string;
  status: string;
  headline: string;
  items: string[];
  needsUser?: string[];
}

interface BriefingData {
  generatedAt: string;
  persona: string;
  enabled: boolean;
  nextScheduledAt: string | null;
  spokenSummary: string;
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

interface ReminderItem {
  id: string;
  title: string;
  dueAt: string;
  status: string;
  recurrence?: string;
  snoozedUntil?: string;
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
  const [briefing, setBriefing] = useState<BriefingData | null>(null);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [delegations, setDelegations] = useState<DelegationItem[]>([]);
  const [events, setEvents] = useState<CalendarEventItem[]>([]);
  const [reminders, setReminders] = useState<ReminderItem[]>([]);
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
  const [remTitle, setRemTitle] = useState('');
  const [remDue, setRemDue] = useState('');
  const [remRecurrence, setRemRecurrence] = useState('');
  const [delPersona, setDelPersona] = useState<'coder' | 'designer'>('coder');
  const [delTitle, setDelTitle] = useState('');
  const [delBody, setDelBody] = useState('');

  const refreshAll = useCallback(async (commitBriefing = false) => {
    try {
      const bUrl = commitBriefing
        ? `/api/v1/briefing?tz=${encodeURIComponent(browserTz)}`
        : `/api/v1/briefing?peek=1&tz=${encodeURIComponent(browserTz)}`;
      const [bRes, aRes, dRes, cRes, rRes] = await Promise.all([
        fetch(bUrl),
        fetch('/api/v1/approvals'),
        fetch('/api/v1/delegate'),
        fetch('/api/v1/calendar'),
        fetch('/api/v1/reminders'),
      ]);
      if (bRes.ok) setBriefing(await bRes.json());
      if (aRes.ok) setApprovals((await aRes.json()).approvals ?? []);
      if (dRes.ok) setDelegations((await dRes.json()).delegations ?? []);
      if (cRes.ok) setEvents((await cRes.json()).events ?? []);
      if (rRes.ok) setReminders((await rRes.json()).reminders ?? []);
      setErrorMsg('');
      if (commitBriefing) setStatusMsg('Briefing report window committed.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load Secretary console data.');
    }
  }, [browserTz]);

  // Initial fetch. Kicked off from a timer callback rather than
  // synchronously in the effect body (react-hooks/set-state-in-effect);
  // the first load still starts before the next paint.
  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshAll(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [refreshAll]);

  const handlePlayBriefing = async () => {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/v1/briefing/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
      body: JSON.stringify({ title: evTitle.trim(), startsAt: new Date(evStart).toISOString() }),
    });
    if (res.ok) {
      setEvTitle('');
      setEvStart('');
      await refreshAll(false);
    } else {
      const j = await res.json().catch(() => ({}));
      setErrorMsg(j?.error?.message || 'Could not create event.');
    }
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

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h1 className="text-2xl font-bold text-indigo-300 flex items-center gap-2">
              <span>🎙️</span> Secretary Console
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              Visible brain: memory, promotions, debriefs, scope manifests, autonomy, commitments, audit &amp; chat — plus briefings, tap-to-approve, delegations &amp; CalDAV sync · TZ: <span className="font-mono text-slate-300">{browserTz}</span>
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
        {/* Executive Briefing */}
        <section className="rounded-lg border border-indigo-500/30 bg-slate-900/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-indigo-300">Executive Briefing</h2>
            <div className="flex gap-2">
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
            </div>
          </div>
          {audioUrl && (
            <audio controls autoPlay src={audioUrl} className="w-full h-9" />
          )}
          <p className="text-sm text-slate-200 bg-slate-950/60 border border-slate-800 rounded-sm p-3">
            {briefing?.spokenSummary || 'Loading briefing…'}
          </p>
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

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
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

          {/* Calendar & CalDAV Sync */}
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
            <form onSubmit={handleCreateEvent} className="flex flex-wrap gap-2">
              <input
                value={evTitle}
                onChange={(e) => setEvTitle(e.target.value)}
                placeholder="Event title"
                className="flex-1 min-w-[140px] bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <input
                type="datetime-local"
                value={evStart}
                onChange={(e) => setEvStart(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-sm px-2 py-1 text-xs"
              />
              <button type="submit" className="px-3 py-1 text-xs rounded-sm bg-emerald-600 hover:bg-emerald-500">
                Add
              </button>
            </form>
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {events.map((ev) => (
                <div key={ev.id} className="flex items-center justify-between p-2 rounded-sm border border-slate-800 bg-slate-950/50 text-xs">
                  <div>
                    <div className="text-slate-100">{ev.title}</div>
                    <div className="text-[10px] font-mono text-slate-400">
                      {new Date(ev.startsAt).toLocaleString()} {ev.externalSource ? `· ${ev.externalSource}` : ''}
                    </div>
                  </div>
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
                  {r.status === 'pending' && (
                    <div className="flex gap-1.5">
                      <button
                        onClick={() => void handleReminderAction(r.id, { action: 'complete' })}
                        className="px-2 py-0.5 text-[10px] rounded-sm bg-emerald-700 hover:bg-emerald-600"
                      >
                        Complete
                      </button>
                      <button
                        onClick={() => void handleReminderAction(r.id, { action: 'snooze', minutes: 60 })}
                        className="px-2 py-0.5 text-[10px] rounded-sm bg-slate-700 hover:bg-slate-600"
                      >
                        Snooze 1h
                      </button>
                    </div>
                  )}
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
