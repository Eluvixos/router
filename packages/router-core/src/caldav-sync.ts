/**
 * Bidirectional CalDAV + read-only .ics feed sync for Secretary Mode 2.0.
 *
 * Security invariants:
 * - Every outbound fetch is validated via `validateUpstreamHttpEndpoint` (even when
 *   `fetchImpl` is injected in unit tests) and uses `fetchWithPinnedDnsAndRedirects`
 *   in production.
 * - Non-loopback endpoints require HTTPS (plain HTTP allowed only for loopback, or
 *   validated RFC1918/Tailscale LAN hosts when `allowLanHttp: true`).
 * - Credentials (`url`, `username`, `password`, `bearerToken`) resolve via
 *   `resolveUpstreamSecret` and are never logged or returned.
 * - Outbound CalDAV PUT/DELETE writes fail closed unless `caldav.writeEnabled === true`.
 * - Remote `href` values returned by CalDAV servers are checked to be same-origin with
 *   `collectionUrl` so a hostile server cannot redirect credentials elsewhere.
 */
import type { CalendarEvent, CalendarService } from './calendar.js';
import type { CalDavSyncConfig, IcsFeedConfig } from './secretary-types.js';
import type { ConnectorFetch } from './connectors.js';
import { validateUpstreamHttpEndpoint } from './ssrf-guard.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';
import { resolveUpstreamSecret } from './secrets.js';
import { readCappedText } from './fetch-policy.js';

const MAX_ICS_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_TIMEOUT_MS = 12_000;

export class CalendarSyncError extends Error {
  readonly code: 'invalid_config' | 'ssrf_blocked' | 'write_disabled' | 'remote_error';
  constructor(code: CalendarSyncError['code'], message: string) {
    super(message);
    this.name = 'CalendarSyncError';
    this.code = code;
  }
}

export interface ParsedIcsEvent {
  uid: string;
  title: string;
  startsAt: string;
  endsAt?: string;
  location?: string;
  notes?: string;
}

export interface IcsSyncResult {
  sourceId: string;
  created: number;
  updated: number;
  total: number;
}

export interface CalDavSyncResult {
  direction: 'pull' | 'push' | 'bidirectional';
  pulled: number;
  created: number;
  updated: number;
  pushed: number;
  errors: string[];
}

export interface CalDavPushResult {
  uid: string;
  remoteHref: string;
  etag?: string;
  status: number;
}

function unescapeIcsText(raw: string): string {
  return raw
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function escapeIcsText(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function formatIcsUtc(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

function parseIcsDateValue(rawValue: string, params: string): string | null {
  const value = rawValue.trim();
  // All-day YYYYMMDD
  if (/^\d{8}$/.test(value)) {
    const y = value.slice(0, 4);
    const m = value.slice(4, 6);
    const d = value.slice(6, 8);
    const ms = Date.parse(`${y}-${m}-${d}T00:00:00.000Z`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  // YYYYMMDDTHHMMSS(Z)
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i.exec(value);
  if (!match) {
    const fallback = Date.parse(value);
    return Number.isFinite(fallback) ? new Date(fallback).toISOString() : null;
  }
  const [, y, mo, d, h, mi, s, zFlag] = match;
  if (zFlag) {
    return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.000Z`).toISOString();
  }
  const tzMatch = /TZID=([^;:]+)/i.exec(params);
  if (tzMatch) {
    const tz = tzMatch[1].replace(/^"|"$/g, '').trim();
    try {
      const asUtcGuess = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.000Z`);
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).formatToParts(asUtcGuess);
      const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
      const localAsUtc = Date.UTC(
        get('year'),
        get('month') - 1,
        get('day'),
        get('hour') % 24,
        get('minute'),
        get('second')
      );
      const offsetMs = localAsUtc - asUtcGuess.getTime();
      return new Date(asUtcGuess.getTime() - offsetMs).toISOString();
    } catch {
      // Invalid TZID falls back to UTC
    }
  }
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.000Z`).toISOString();
}

/** Pure RFC 5545 iCalendar parser (line-unfolding + VEVENT extraction, 1 MiB cap). */
export function parseIcsEvents(icsText: string): ParsedIcsEvent[] {
  if (typeof icsText !== 'string' || !icsText) return [];
  const bounded = icsText.length > MAX_ICS_BYTES ? icsText.slice(0, MAX_ICS_BYTES) : icsText;
  // Unfold continuation lines per RFC 5545 §3.1
  const unfolded = bounded.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  const events: ParsedIcsEvent[] = [];
  let current: Partial<ParsedIcsEvent> | null = null;
  let synthIdx = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (current && current.startsAt && current.title) {
        events.push({
          uid: current.uid || `ics-${synthIdx++}-${Date.parse(current.startsAt)}`,
          title: current.title,
          startsAt: current.startsAt,
          ...(current.endsAt && current.endsAt > current.startsAt ? { endsAt: current.endsAt } : {}),
          ...(current.location ? { location: current.location } : {}),
          ...(current.notes ? { notes: current.notes } : {}),
        });
      }
      current = null;
      continue;
    }
    if (!current) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const left = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1);
    const semiIdx = left.indexOf(';');
    const prop = (semiIdx === -1 ? left : left.slice(0, semiIdx)).toUpperCase();
    const params = semiIdx === -1 ? '' : left.slice(semiIdx + 1);

    if (prop === 'UID') {
      current.uid = val.trim();
    } else if (prop === 'SUMMARY') {
      current.title = unescapeIcsText(val).trim();
    } else if (prop === 'DTSTART') {
      const iso = parseIcsDateValue(val, params);
      if (iso) current.startsAt = iso;
    } else if (prop === 'DTEND') {
      const iso = parseIcsDateValue(val, params);
      if (iso) current.endsAt = iso;
    } else if (prop === 'LOCATION') {
      const loc = unescapeIcsText(val).trim();
      if (loc) current.location = loc;
    } else if (prop === 'DESCRIPTION') {
      const desc = unescapeIcsText(val).trim();
      if (desc) current.notes = desc;
    }
  }
  return events;
}

/** Pure RFC 5545 iCalendar serializer for a single CalendarEvent. */
export function serializeCalendarEventToIcs(event: CalendarEvent): string {
  const uid = (event.uid || `${event.id}@eluvix.local`).replace(/[\r\n]/g, '');
  const nowUtc = formatIcsUtc(new Date().toISOString());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Eluvix//Secretary Mode 2.0//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${nowUtc}`,
    `DTSTART:${formatIcsUtc(event.startsAt)}`,
    ...(event.endsAt ? [`DTEND:${formatIcsUtc(event.endsAt)}`] : []),
    `SUMMARY:${escapeIcsText(event.title)}`,
    ...(event.location ? [`LOCATION:${escapeIcsText(event.location)}`] : []),
    ...(event.notes ? [`DESCRIPTION:${escapeIcsText(event.notes)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function isPrivateLanHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

async function assertSafeCalendarUrl(
  rawUrl: string,
  allowLanHttp?: boolean
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CalendarSyncError('invalid_config', 'Calendar URL is invalid.');
  }
  if (parsed.username || parsed.password) {
    throw new CalendarSyncError(
      'invalid_config',
      'Embedded credentials in calendar URL are not allowed; use username/password or bearerToken fields.'
    );
  }
  const loopback = isLoopbackHost(parsed.hostname);
  const lanAllowed = Boolean(allowLanHttp && isPrivateLanHost(parsed.hostname));
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (loopback || lanAllowed))) {
    throw new CalendarSyncError(
      'ssrf_blocked',
      'Calendar URL must use https:// (http:// only allowed on loopback or explicitly enabled LAN).'
    );
  }
  const check = await validateUpstreamHttpEndpoint(rawUrl, {
    allowLoopbackAndLan: loopback || Boolean(allowLanHttp),
  });
  if (!check.ok) {
    throw new CalendarSyncError(
      'ssrf_blocked',
      `Calendar endpoint rejected by SSRF guard: ${check.reason || 'blocked target'}.`
    );
  }
  return parsed;
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#13;/g, '\r')
    .replace(/&#10;/g, '\n')
    .replace(/&amp;/g, '&');
}

export interface CalDavResponseEntry {
  href?: string;
  etag?: string;
  calendarData: string;
}

/** Parse WebDAV 207 Multi-Status XML for href, getetag, and calendar-data blocks. */
export function parseCalDavMultiStatus(xml: string): CalDavResponseEntry[] {
  const entries: CalDavResponseEntry[] = [];
  const responseRegex = /<(?:[A-Za-z0-9_-]+:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = responseRegex.exec(xml)) !== null) {
    const block = match[1];
    const hrefMatch = /<(?:[A-Za-z0-9_-]+:)?href(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/i.exec(block);
    const etagMatch = /<(?:[A-Za-z0-9_-]+:)?getetag(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?getetag>/i.exec(block);
    const dataMatch = /<(?:[A-Za-z0-9_-]+:)?calendar-data(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?calendar-data>/i.exec(block);
    if (!dataMatch) continue;
    entries.push({
      ...(hrefMatch ? { href: unescapeXml(hrefMatch[1]).trim() } : {}),
      ...(etagMatch ? { etag: unescapeXml(etagMatch[1]).trim() } : {}),
      calendarData: unescapeXml(dataMatch[1]),
    });
  }
  return entries;
}

async function buildCalDavAuthHeaders(config: CalDavSyncConfig): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (config.bearerToken?.trim()) {
    const token = await resolveUpstreamSecret(config.bearerToken);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      return headers;
    }
  }
  if (config.username?.trim() && config.password?.trim()) {
    const [user, pass] = await Promise.all([
      resolveUpstreamSecret(config.username),
      resolveUpstreamSecret(config.password),
    ]);
    if (user && pass) {
      headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
    }
  }
  return headers;
}

const defaultFetch: ConnectorFetch = (url, init) =>
  fetchWithPinnedDnsAndRedirects(url, init ?? {});

function resolveSameOriginRemoteUrl(collectionUrl: URL, remoteHref: string | undefined, uid: string): string {
  if (remoteHref) {
    const resolved = new URL(remoteHref, collectionUrl.toString());
    if (resolved.origin !== collectionUrl.origin) {
      throw new CalendarSyncError(
        'ssrf_blocked',
        'CalDAV remoteHref does not match collectionUrl origin.'
      );
    }
    return resolved.toString();
  }
  const base = collectionUrl.toString().replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(uid)}.ics`;
}

/** Pull events from a read-only .ics subscription feed URL. */
export async function syncIcsFeed(
  service: CalendarService,
  userId: string,
  feed: IcsFeedConfig,
  deps: { fetchImpl?: ConnectorFetch; timeoutMs?: number } = {}
): Promise<IcsSyncResult> {
  const resolvedUrl = await resolveUpstreamSecret(feed.url);
  if (!resolvedUrl) {
    throw new CalendarSyncError('invalid_config', `Feed ${feed.id} URL could not be resolved.`);
  }
  await assertSafeCalendarUrl(resolvedUrl, feed.allowLanHttp);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('ics sync timed out')), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  try {
    const res = await fetchImpl(resolvedUrl, {
      method: 'GET',
      headers: { Accept: 'text/calendar, text/plain;q=0.8' },
      signal: controller.signal,
      allowLoopbackAndLan: isLoopbackHost(new URL(resolvedUrl).hostname) || Boolean(feed.allowLanHttp),
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch {}
      throw new CalendarSyncError('remote_error', `ICS feed returned HTTP ${res.status}.`);
    }
    const text = await readCappedText(res, MAX_ICS_BYTES);
    const parsed = parseIcsEvents(text);
    let created = 0;
    let updated = 0;
    for (const ev of parsed) {
      const result = service.upsertExternalEvent(userId, {
        ...ev,
        externalSource: feed.id || 'ics-feed',
      });
      if (result.action === 'created') created++;
      else updated++;
    }
    return { sourceId: feed.id || 'ics-feed', created, updated, total: parsed.length };
  } finally {
    clearTimeout(timer);
  }
}

/** Push a single local CalendarEvent to CalDAV via PUT (writeEnabled must be true). */
export async function pushEventToCalDav(
  event: CalendarEvent,
  config: CalDavSyncConfig,
  deps: { fetchImpl?: ConnectorFetch; timeoutMs?: number } = {}
): Promise<CalDavPushResult> {
  if (config.writeEnabled !== true) {
    throw new CalendarSyncError(
      'write_disabled',
      'CalDAV outbound writes are disabled (calendar.caldav.writeEnabled).'
    );
  }
  const resolvedCollection = config.collectionUrl
    ? await resolveUpstreamSecret(config.collectionUrl)
    : null;
  if (!resolvedCollection) {
    throw new CalendarSyncError('invalid_config', 'CalDAV collectionUrl is required.');
  }
  const collectionUrl = await assertSafeCalendarUrl(resolvedCollection, config.allowLanHttp);
  const uid = event.uid || `${event.id}@eluvix.local`;
  const targetUrl = resolveSameOriginRemoteUrl(collectionUrl, event.remoteHref, uid);
  await assertSafeCalendarUrl(targetUrl, config.allowLanHttp);

  const authHeaders = await buildCalDavAuthHeaders(config);
  const headers: Record<string, string> = {
    'Content-Type': 'text/calendar; charset=utf-8',
    ...authHeaders,
    ...(event.etag ? { 'If-Match': event.etag } : { 'If-None-Match': '*' }),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('caldav put timed out')), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  try {
    const res = await fetchImpl(targetUrl, {
      method: 'PUT',
      headers,
      body: serializeCalendarEventToIcs({ ...event, uid }),
      signal: controller.signal,
      allowLoopbackAndLan: isLoopbackHost(collectionUrl.hostname) || Boolean(config.allowLanHttp),
    });
    try { await res.body?.cancel(); } catch {}
    if (!res.ok) {
      throw new CalendarSyncError('remote_error', `CalDAV PUT failed (HTTP ${res.status}).`);
    }
    const etag = res.headers.get('etag') || undefined;
    const remoteHref = new URL(targetUrl).pathname;
    return { uid, remoteHref, ...(etag ? { etag } : {}), status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

/** Delete a remote CalDAV event via DELETE (writeEnabled must be true). */
export async function deleteEventFromCalDav(
  event: CalendarEvent,
  config: CalDavSyncConfig,
  deps: { fetchImpl?: ConnectorFetch; timeoutMs?: number } = {}
): Promise<{ deleted: boolean; status: number }> {
  if (config.writeEnabled !== true) {
    throw new CalendarSyncError(
      'write_disabled',
      'CalDAV outbound writes are disabled (calendar.caldav.writeEnabled).'
    );
  }
  const resolvedCollection = config.collectionUrl
    ? await resolveUpstreamSecret(config.collectionUrl)
    : null;
  if (!resolvedCollection) {
    throw new CalendarSyncError('invalid_config', 'CalDAV collectionUrl is required.');
  }
  const collectionUrl = await assertSafeCalendarUrl(resolvedCollection, config.allowLanHttp);
  const uid = event.uid || `${event.id}@eluvix.local`;
  const targetUrl = resolveSameOriginRemoteUrl(collectionUrl, event.remoteHref, uid);
  await assertSafeCalendarUrl(targetUrl, config.allowLanHttp);

  const authHeaders = await buildCalDavAuthHeaders(config);
  const headers: Record<string, string> = {
    ...authHeaders,
    ...(event.etag ? { 'If-Match': event.etag } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('caldav delete timed out')), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  try {
    const res = await fetchImpl(targetUrl, {
      method: 'DELETE',
      headers,
      signal: controller.signal,
      allowLoopbackAndLan: isLoopbackHost(collectionUrl.hostname) || Boolean(config.allowLanHttp),
    });
    try { await res.body?.cancel(); } catch {}
    if (res.status === 404 || res.ok) {
      return { deleted: true, status: res.status };
    }
    throw new CalendarSyncError('remote_error', `CalDAV DELETE failed (HTTP ${res.status}).`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bidirectional CalDAV sync:
 * - Pull: REPORT (calendar-query) with fallback to GET for single .ics endpoints.
 * - Push: when `writeEnabled === true` and `direction !== 'pull'`, pushes local
 *   events lacking an `externalSource` (or marked `'local'`) to CalDAV.
 */
export async function syncCalDavCalendar(
  service: CalendarService,
  userId: string,
  config: CalDavSyncConfig,
  deps: {
    direction?: 'pull' | 'push' | 'bidirectional';
    now?: Date;
    fetchImpl?: ConnectorFetch;
    timeoutMs?: number;
  } = {}
): Promise<CalDavSyncResult> {
  const direction = deps.direction ?? 'bidirectional';
  const result: CalDavSyncResult = {
    direction,
    pulled: 0,
    created: 0,
    updated: 0,
    pushed: 0,
    errors: [],
  };
  if (direction === 'push' && config.writeEnabled !== true) {
    throw new CalendarSyncError(
      'write_disabled',
      'CalDAV outbound writes are disabled (calendar.caldav.writeEnabled).'
    );
  }
  const resolvedCollection = config.collectionUrl
    ? await resolveUpstreamSecret(config.collectionUrl)
    : null;
  if (!resolvedCollection) {
    throw new CalendarSyncError('invalid_config', 'CalDAV collectionUrl is required.');
  }
  const collectionUrl = await assertSafeCalendarUrl(resolvedCollection, config.allowLanHttp);
  const now = deps.now ?? new Date();
  const pastDays = Math.max(0, Math.min(365, config.pastDays ?? 7));
  const futureDays = Math.max(1, Math.min(730, config.futureDays ?? 60));
  const fromDate = new Date(now.getTime() - pastDays * 86_400_000);
  const toDate = new Date(now.getTime() + futureDays * 86_400_000);
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  const authHeaders = await buildCalDavAuthHeaders(config);

  // Pull phase
  if (direction === 'pull' || direction === 'bidirectional') {
    const queryBody = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag/>
    <C:calendar-data/>
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="${formatIcsUtc(fromDate.toISOString())}" end="${formatIcsUtc(toDate.toISOString())}"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('caldav report timed out')), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      let res = await fetchImpl(collectionUrl.toString(), {
        method: 'REPORT',
        headers: {
          Depth: '1',
          'Content-Type': 'application/xml; charset=utf-8',
          ...authHeaders,
        },
        body: queryBody,
        signal: controller.signal,
        allowLoopbackAndLan: isLoopbackHost(collectionUrl.hostname) || Boolean(config.allowLanHttp),
      });
      if ((res.status === 405 || res.status === 501) && collectionUrl.pathname.endsWith('.ics')) {
        try { await res.body?.cancel(); } catch {}
        res = await fetchImpl(collectionUrl.toString(), {
          method: 'GET',
          headers: { Accept: 'text/calendar', ...authHeaders },
          signal: controller.signal,
          allowLoopbackAndLan: isLoopbackHost(collectionUrl.hostname) || Boolean(config.allowLanHttp),
        });
        if (!res.ok) {
          try { await res.body?.cancel(); } catch {}
          throw new CalendarSyncError('remote_error', `CalDAV GET fallback failed (HTTP ${res.status}).`);
        }
        const icsText = await readCappedText(res, MAX_ICS_BYTES);
        for (const ev of parseIcsEvents(icsText)) {
          const up = service.upsertExternalEvent(userId, { ...ev, externalSource: 'caldav' });
          result.pulled++;
          if (up.action === 'created') result.created++;
          else result.updated++;
        }
      } else {
        if (!res.ok && res.status !== 207) {
          try { await res.body?.cancel(); } catch {}
          throw new CalendarSyncError('remote_error', `CalDAV REPORT failed (HTTP ${res.status}).`);
        }
        const xml = await readCappedText(res, MAX_ICS_BYTES * 2);
        const entries = parseCalDavMultiStatus(xml);
        for (const entry of entries) {
          for (const ev of parseIcsEvents(entry.calendarData)) {
            const up = service.upsertExternalEvent(userId, {
              ...ev,
              externalSource: 'caldav',
              ...(entry.etag ? { etag: entry.etag } : {}),
              ...(entry.href ? { remoteHref: entry.href } : {}),
            });
            result.pulled++;
            if (up.action === 'created') result.created++;
            else result.updated++;
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // Push phase (only when writeEnabled === true)
  if ((direction === 'push' || direction === 'bidirectional') && config.writeEnabled === true) {
    const localEvents = service.listEvents(userId, {
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      limit: 100,
    });
    for (const ev of localEvents) {
      if (ev.externalSource && ev.externalSource !== 'local') continue;
      try {
        const pushRes = await pushEventToCalDav(ev, config, {
          fetchImpl: deps.fetchImpl,
          timeoutMs: deps.timeoutMs,
        });
        service.updateEvent(userId, ev.id, {
          uid: pushRes.uid,
          remoteHref: pushRes.remoteHref,
          ...(pushRes.etag ? { etag: pushRes.etag } : {}),
          externalSource: 'caldav',
        });
        result.pushed++;
      } catch (err) {
        result.errors.push(
          `Failed to push event ${ev.id}: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      }
    }
  }

  return result;
}
