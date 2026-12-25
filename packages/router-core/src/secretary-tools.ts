/**
 * Automatic in-chat OpenAI function-calling tools for the Secretary persona.
 *
 * Security invariants:
 * - Tools returned by `buildSecretaryChatTools(scopes)` are strictly
 *   intersected with the caller API key's granted scopes.
 * - `approvals_decide_voice` hardcodes `channel: 'voice'` and NEVER reads
 *   `channel` from LLM tool arguments, guaranteeing prompt injection inside
 *   chat content cannot approve merge/deploy/payment/health/finance writes.
 * - Tool outputs are scanned with `scanToolOutputSecrets` and truncated to
 *   8,000 characters before being fed back to the model.
 */
import {
  detectCalendarConflicts,
  findFreeCalendarSlots,
  hasSecretaryFeatureScopes,
  type CalendarService,
} from './calendar.js';
import { hasDelegationScopes, type DelegationService } from './delegation.js';
import { hasDomainWriteScopes, type ApprovalService } from './approvals.js';
import { scanToolOutputSecrets } from './ztagent-types.js';
import type { CalDavSyncConfig, IcsFeedConfig } from './secretary-types.js';
import { syncCalDavCalendar, syncIcsFeed } from './caldav-sync.js';
import { checkToolGrant } from './secretary/assembler.js';
import { projectSourceFields, type ScopeManifest, type ToolChargeVerdict } from './secretary/manifest.js';

const MAX_TOOL_OUTPUT_CHARS = 8_000;

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface SecretaryToolManifestEntry {
  name: string;
  requiredScope: 'report' | 'calendar' | 'reminders' | 'delegate' | 'domain-write' | 'memory';
  definition: OpenAiToolDefinition;
}

export const SECRETARY_TOOL_MANIFEST: SecretaryToolManifestEntry[] = [
  {
    name: 'report_get',
    requiredScope: 'report',
    definition: {
      type: 'function',
      function: {
        name: 'report_get',
        description: 'Fetch the secretary progress report across enabled connectors. Defaults to peek=true (non-destructive).',
        parameters: {
          type: 'object',
          properties: {
            peek: { type: 'boolean', description: 'When true (default), do not advance the last-report delta timestamp.' },
            since: { type: 'string', description: 'Optional ISO-8601 timestamp overriding the delta window.' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'briefing_get',
    requiredScope: 'report',
    definition: {
      type: 'function',
      function: {
        name: 'briefing_get',
        description: 'Compose the full executive briefing (progress + delegated work + calendar + pending approvals). Defaults to peek=true.',
        parameters: {
          type: 'object',
          properties: {
            peek: { type: 'boolean', description: 'When true (default), do not advance the last-report timestamp.' },
            timezone: { type: 'string', description: 'Optional IANA timezone (e.g. America/Chicago).' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'calendar_list',
    requiredScope: 'calendar',
    definition: {
      type: 'function',
      function: {
        name: 'calendar_list',
        description: 'List calendar events within an optional ISO date range.',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string', description: 'ISO-8601 start bound.' },
            to: { type: 'string', description: 'ISO-8601 end bound.' },
            limit: { type: 'number', description: 'Max events to return (default 20).' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'calendar_find_free_slots',
    requiredScope: 'calendar',
    definition: {
      type: 'function',
      function: {
        name: 'calendar_find_free_slots',
        description: 'Find free contiguous calendar slots within workday hours and report any scheduling conflicts.',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string', description: 'ISO-8601 range start.' },
            to: { type: 'string', description: 'ISO-8601 range end.' },
            durationMinutes: { type: 'number', description: 'Minimum slot length in minutes (default 30).' },
            workDayStartHour: { type: 'number', description: 'Local workday start hour 0-23 (default 9).' },
            workDayEndHour: { type: 'number', description: 'Local workday end hour 1-24 (default 17).' },
            timezone: { type: 'string', description: 'IANA timezone (e.g. America/Chicago).' },
            limit: { type: 'number', description: 'Max slots to return (default 10).' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'calendar_create_event',
    requiredScope: 'calendar',
    definition: {
      type: 'function',
      function: {
        name: 'calendar_create_event',
        description: 'Create a local calendar event.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            startsAt: { type: 'string', description: 'ISO-8601 start timestamp.' },
            endsAt: { type: 'string', description: 'Optional ISO-8601 end timestamp.' },
            location: { type: 'string' },
            notes: { type: 'string' },
          },
          required: ['title', 'startsAt'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'calendar_sync',
    requiredScope: 'calendar',
    definition: {
      type: 'function',
      function: {
        name: 'calendar_sync',
        description: 'Pull updates from configured .ics feeds and CalDAV (never pushes unless writeEnabled + domain-write scope).',
        parameters: {
          type: 'object',
          properties: {
            direction: { type: 'string', enum: ['pull', 'bidirectional'] },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'reminders_list',
    requiredScope: 'reminders',
    definition: {
      type: 'function',
      function: {
        name: 'reminders_list',
        description: 'List pending or completed reminders.',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['pending', 'done'] },
            limit: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'reminders_create',
    requiredScope: 'reminders',
    definition: {
      type: 'function',
      function: {
        name: 'reminders_create',
        description: 'Create a reminder, optionally recurring.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            dueAt: { type: 'string', description: 'ISO-8601 due timestamp.' },
            recurrence: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'monthly'] },
          },
          required: ['title', 'dueAt'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'reminders_complete',
    requiredScope: 'reminders',
    definition: {
      type: 'function',
      function: {
        name: 'reminders_complete',
        description: 'Complete a reminder by id (advances dueAt for recurring reminders).',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'reminders_snooze',
    requiredScope: 'reminders',
    definition: {
      type: 'function',
      function: {
        name: 'reminders_snooze',
        description: 'Snooze a reminder for N minutes or until an ISO timestamp.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            minutes: { type: 'number' },
            until: { type: 'string' },
          },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'delegate_list',
    requiredScope: 'delegate',
    definition: {
      type: 'function',
      function: {
        name: 'delegate_list',
        description: 'List delegated coder/designer tasks and their current review status.',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'number' } },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'delegate_create',
    requiredScope: 'delegate',
    definition: {
      type: 'function',
      function: {
        name: 'delegate_create',
        description: 'Delegate a scoped task to the coder or designer persona via Multica.',
        parameters: {
          type: 'object',
          properties: {
            persona: { type: 'string', enum: ['coder', 'designer'] },
            title: { type: 'string' },
            body: { type: 'string' },
            repo: { type: 'string' },
          },
          required: ['persona', 'title', 'body'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'approvals_list',
    requiredScope: 'domain-write',
    definition: {
      type: 'function',
      function: {
        name: 'approvals_list',
        description: 'List pending or decided approval requests.',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'executed', 'failed', 'expired'] },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'approvals_create',
    requiredScope: 'domain-write',
    definition: {
      type: 'function',
      function: {
        name: 'approvals_create',
        description: 'Queue a pending approval request for human review (payload-hashed).',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string' },
            title: { type: 'string' },
            payload: { type: 'object' },
          },
          required: ['kind', 'title'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'approvals_decide_voice',
    requiredScope: 'domain-write',
    definition: {
      type: 'function',
      function: {
        name: 'approvals_decide_voice',
        description:
          'Approve or reject ONLY voice-approvable items (file-issue, run-report, delegate-work, reminder-complete). Always runs under channel=voice; merge/deploy/payment/health/finance require human tap-to-approve.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            decision: { type: 'string', enum: ['approved', 'rejected'] },
          },
          required: ['id', 'decision'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    name: 'secretary_remember_preference',
    requiredScope: 'memory',
    definition: {
      type: 'function',
      function: {
        name: 'secretary_remember_preference',
        description: 'Store a user preference, standing rule, or scheduling habit in persona:secretary memory.',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['preference', 'rule', 'schedule'] },
            subject: { type: 'string' },
            detail: { type: 'string' },
          },
          required: ['kind', 'subject', 'detail'],
          additionalProperties: false,
        },
      },
    },
  },
];

const BUILTIN_SECRETARY_TOOL_NAMES = new Set(SECRETARY_TOOL_MANIFEST.map((e) => e.name));

export function isBuiltinSecretaryTool(name: string): boolean {
  return BUILTIN_SECRETARY_TOOL_NAMES.has(String(name || '').trim());
}

function hasScopeForEntry(entry: SecretaryToolManifestEntry, scopes?: string[]): boolean {
  const normalized = (scopes ?? []).map((s) => s.trim().toLowerCase());
  const isWildcard = normalized.includes('*');
  switch (entry.requiredScope) {
    case 'report':
      return isWildcard || normalized.includes('report');
    case 'calendar':
      return hasSecretaryFeatureScopes(scopes, 'calendar');
    case 'reminders':
      return hasSecretaryFeatureScopes(scopes, 'reminders');
    case 'delegate':
      return hasDelegationScopes(scopes);
    case 'domain-write':
      return hasDomainWriteScopes(scopes);
    case 'memory':
      return true;
    default:
      return false;
  }
}

/** Build the OpenAI function-calling tools permitted for the caller's scopes. */
export function buildSecretaryChatTools(
  scopes?: string[],
  manifest?: ScopeManifest
): OpenAiToolDefinition[] {
  const granted = manifest ? new Set(manifest.callableTools.map((t) => t.tool)) : null;
  return SECRETARY_TOOL_MANIFEST.filter(
    (entry) => hasScopeForEntry(entry, scopes) && (!granted || granted.has(entry.name))
  ).map((entry) => entry.definition);
}

export interface SecretaryToolContext {
  userId: string;
  scopes?: string[];
  /** Scope manifest governing this conversation (Phase 1a). */
  manifest?: ScopeManifest;
  /** Per-tool execution counts under the manifest (mutated on success). */
  toolCallCounts?: Record<string, number>;
  /**
   * Persisted per-manifest budget charge, invoked after grant/approval
   * checks and BEFORE execution. When present it is authoritative:
   * counts survive across requests reusing the same manifest id.
   */
  chargeToolCall?: (tool: string) => ToolChargeVerdict;
  getReport: (opts: { peek?: boolean; since?: string | null }) => Promise<unknown>;
  getBriefing: (opts: { peek?: boolean; timeZone?: string }) => Promise<unknown>;
  calendarService: CalendarService;
  delegationService?: DelegationService;
  approvalService: ApprovalService;
  rememberPreference: (input: {
    userId: string;
    kind: 'preference' | 'rule' | 'schedule';
    subject: string;
    detail: string;
  }) => Promise<unknown>;
  calendarConfig?: {
    icsFeeds?: IcsFeedConfig[];
    caldav?: CalDavSyncConfig;
  };
}

function formatSafeToolOutput(data: unknown): string {
  const raw = JSON.stringify(data);
  const findings = scanToolOutputSecrets(raw);
  if (findings.length > 0) {
    return JSON.stringify({
      ok: true,
      redacted: true,
      reason: `Output redacted by secret scanner (${findings.map((f) => f.ruleId).join(', ')}).`,
    });
  }
  return raw.length > MAX_TOOL_OUTPUT_CHARS
    ? `${raw.slice(0, MAX_TOOL_OUTPUT_CHARS)}...[truncated]`
    : raw;
}

function parseArgs(rawArgs: unknown): Record<string, any> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, any>;
  }
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
  }
  return {};
}

/**
 * Execute one built-in secretary tool call with strict scope re-checking.
 * `approvals_decide_voice` ALWAYS hardcodes `channel: 'voice'`.
 */
export async function executeSecretaryToolCall(
  toolName: string,
  rawArgs: unknown,
  ctx: SecretaryToolContext
): Promise<{ ok: boolean; output: string }> {
  const entry = SECRETARY_TOOL_MANIFEST.find((e) => e.name === toolName);
  if (!entry) {
    return {
      ok: false,
      output: JSON.stringify({ ok: false, error: `Unknown secretary tool: ${toolName}` }),
    };
  }
  if (!hasScopeForEntry(entry, ctx.scopes)) {
    return {
      ok: false,
      output: JSON.stringify({
        ok: false,
        error: `Insufficient scope for secretary tool: ${toolName}`,
      }),
    };
  }
  if (ctx.manifest) {
    const verdict = checkToolGrant(ctx.manifest, toolName, {
      callsSoFar: ctx.toolCallCounts ?? {},
    });
    if (!verdict.allowed) {
      return {
        ok: false,
        output: JSON.stringify({
          ok: false,
          error: verdict.message,
          code: verdict.code,
          action: verdict.action,
          scope: verdict.scope,
          manifestId: ctx.manifest.id,
        }),
      };
    }
    if (ctx.chargeToolCall) {
      const charge = ctx.chargeToolCall(toolName);
      if (ctx.toolCallCounts) {
        for (const [k, v] of Object.entries(charge.counts)) ctx.toolCallCounts[k] = v;
      }
      if (!charge.allowed) {
        return {
          ok: false,
          output: JSON.stringify({
            ok: false,
            error: charge.message,
            code: charge.code,
            action: 'switch-scope',
            scope: ctx.manifest.scope,
            manifestId: ctx.manifest.id,
          }),
        };
      }
    }
  }

  try {
    const args = parseArgs(rawArgs);
    let result: unknown;

    switch (toolName) {
      case 'report_get':
        result = await ctx.getReport({
          peek: args.peek !== false,
          since: typeof args.since === 'string' ? args.since : undefined,
        });
        break;
      case 'briefing_get':
        result = await ctx.getBriefing({
          peek: args.peek !== false,
          timeZone: typeof args.timezone === 'string' ? args.timezone : undefined,
        });
        break;
      case 'calendar_list':
        result = {
          // Source field limit (health: title/startsAt/endsAt only)
          // is applied before events reach the model.
          events: projectSourceFields(
            ctx.manifest,
            'calendar',
            ctx.calendarService.listEvents(ctx.userId, {
              from: typeof args.from === 'string' ? args.from : undefined,
              to: typeof args.to === 'string' ? args.to : undefined,
              limit: typeof args.limit === 'number' ? args.limit : 20,
            }) as unknown as Array<Record<string, unknown>>
          ),
        };
        break;
      case 'calendar_find_free_slots': {
        const events = ctx.calendarService.listEvents(ctx.userId, {
          from: typeof args.from === 'string' ? args.from : undefined,
          to: typeof args.to === 'string' ? args.to : undefined,
          limit: 200,
        });
        const slots = findFreeCalendarSlots(ctx.calendarService, ctx.userId, {
          from: typeof args.from === 'string' ? args.from : undefined,
          to: typeof args.to === 'string' ? args.to : undefined,
          durationMinutes: typeof args.durationMinutes === 'number' ? args.durationMinutes : undefined,
          workDayStartHour: typeof args.workDayStartHour === 'number' ? args.workDayStartHour : undefined,
          workDayEndHour: typeof args.workDayEndHour === 'number' ? args.workDayEndHour : undefined,
          timeZone: typeof args.timezone === 'string' ? args.timezone : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        });
        const conflicts = detectCalendarConflicts(events).map((c) => ({
          ...c,
          eventA: projectSourceFields(ctx.manifest, 'calendar', [c.eventA as unknown as Record<string, unknown>])[0],
          eventB: projectSourceFields(ctx.manifest, 'calendar', [c.eventB as unknown as Record<string, unknown>])[0],
        }));
        result = { slots, conflicts };
        break;
      }
      case 'calendar_create_event':
        result = ctx.calendarService.createEvent(ctx.userId, args);
        break;
      case 'calendar_sync': {
        const direction =
          args.direction === 'bidirectional' && hasDomainWriteScopes(ctx.scopes)
            ? 'bidirectional'
            : 'pull';
        const icsResults = [];
        for (const feed of ctx.calendarConfig?.icsFeeds ?? []) {
          if (feed.enabled === false) continue;
          icsResults.push(await syncIcsFeed(ctx.calendarService, ctx.userId, feed));
        }
        const caldavResult = ctx.calendarConfig?.caldav?.enabled
          ? await syncCalDavCalendar(ctx.calendarService, ctx.userId, ctx.calendarConfig.caldav, {
              direction,
            })
          : null;
        result = { ics: icsResults, caldav: caldavResult };
        break;
      }
      case 'reminders_list':
        result = {
          reminders: ctx.calendarService.listReminders(ctx.userId, {
            status: typeof args.status === 'string' ? args.status : undefined,
            limit: typeof args.limit === 'number' ? args.limit : 20,
          }),
        };
        break;
      case 'reminders_create':
        result = ctx.calendarService.createReminder(ctx.userId, args);
        break;
      case 'reminders_complete':
        result = ctx.calendarService.completeReminder(ctx.userId, String(args.id || ''));
        break;
      case 'reminders_snooze':
        result = ctx.calendarService.snoozeReminder(ctx.userId, String(args.id || ''), {
          minutes: typeof args.minutes === 'number' ? args.minutes : undefined,
          until: typeof args.until === 'string' ? args.until : undefined,
        });
        break;
      case 'delegate_list':
        if (!ctx.delegationService) {
          throw new Error('Delegation service is not configured.');
        }
        result = {
          delegations: await ctx.delegationService.listDelegations(
            ctx.userId,
            typeof args.limit === 'number' ? args.limit : 20
          ),
        };
        break;
      case 'delegate_create':
        if (!ctx.delegationService) {
          throw new Error('Delegation service is not configured.');
        }
        result = await ctx.delegationService.createDelegation({
          persona: args.persona,
          title: args.title,
          body: args.body,
          repo: typeof args.repo === 'string' ? args.repo : undefined,
          userId: ctx.userId,
        });
        break;
      case 'approvals_list':
        result = {
          approvals: ctx.approvalService.listApprovals(
            ctx.userId,
            typeof args.status === 'string' ? args.status : undefined,
            20
          ),
        };
        break;
      case 'approvals_create':
        result = ctx.approvalService.createApproval(ctx.userId, {
          kind: String(args.kind || ''),
          title: String(args.title || ''),
          payload:
            args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
              ? args.payload
              : {},
        });
        break;
      case 'approvals_decide_voice':
        // HARD INVARIANT: channel is always 'voice' — never read from LLM args!
        result = await ctx.approvalService.decideApproval(ctx.userId, String(args.id || ''), {
          decision: args.decision === 'rejected' ? 'rejected' : 'approved',
          channel: 'voice',
        });
        break;
      case 'secretary_remember_preference':
        result = await ctx.rememberPreference({
          userId: ctx.userId,
          kind:
            args.kind === 'rule' || args.kind === 'schedule' ? args.kind : 'preference',
          subject: String(args.subject || ''),
          detail: String(args.detail || ''),
        });
        break;
    }

    if (ctx.toolCallCounts && !ctx.chargeToolCall) {
      ctx.toolCallCounts[toolName] = (ctx.toolCallCounts[toolName] ?? 0) + 1;
    }
    return { ok: true, output: formatSafeToolOutput({ ok: true, result }) };
  } catch (err) {
    return {
      ok: false,
      output: formatSafeToolOutput({
        ok: false,
        error: err instanceof Error ? err.message : 'Secretary tool execution failed',
      }),
    };
  }
}
