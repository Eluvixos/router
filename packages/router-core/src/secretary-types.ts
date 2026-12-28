/**
 * Browser-safe Secretary Mode 2.0 configuration types, presets, and constants.
 *
 * IMPORTANT: Keep ZERO `node:*` imports in this file so `SecretaryPersonaNode.tsx`,
 * `compiler.ts`, `decompiler.ts`, `diagnostics.ts`, and `/secretary` UI can import
 * from `@eluvixos/router-core/secretary-types`.
 */

export interface IcsFeedConfig {
  id: string;
  name?: string;
  /** Feed URL or SecretRef (`env:ICS_FEED_URL`, ...). */
  url: string;
  enabled?: boolean;
  /** Allow plain http:// for validated RFC1918/Tailscale LAN hosts. */
  allowLanHttp?: boolean;
}

export interface CalDavSyncConfig {
  enabled?: boolean;
  /** CalDAV collection URL, e.g. https://cloud.example.com/remote.php/dav/calendars/user/personal/ */
  collectionUrl?: string;
  /** Literal username or SecretRef (`env:CALDAV_USER`, ...). */
  username?: string;
  /** Literal password/app-password or SecretRef (`env:CALDAV_PASS`, ...). */
  password?: string;
  /** Alternative bearer token or SecretRef (`env:CALDAV_TOKEN`, ...). */
  bearerToken?: string;
  /** Master switch for outbound CalDAV PUT/DELETE writes. Default false (read-only pull). */
  writeEnabled?: boolean;
  /** Automatically push local create/update/delete events to CalDAV. Default false. */
  autoPush?: boolean;
  /** Allow plain http:// for validated RFC1918/Tailscale LAN hosts. */
  allowLanHttp?: boolean;
  /** Past days window for REPORT time-range query. Default 7. */
  pastDays?: number;
  /** Future days window for REPORT time-range query. Default 60. */
  futureDays?: number;
}

export interface CalendarConfig {
  /** Default IANA timezone for calendar day boundaries and spoken summaries. */
  timezone?: string;
  /** Read-only .ics subscription feeds. */
  icsFeeds?: IcsFeedConfig[];
  /** Bidirectional CalDAV sync settings. */
  caldav?: CalDavSyncConfig;
}

export const SECRETARY_SCOPE_IDS = [
  'personal',
  'projects',
  'health',
  'family',
  'side-conversation',
  'briefing',
] as const;

export type SecretaryScopeId = (typeof SECRETARY_SCOPE_IDS)[number];

export type SecretaryAutonomyMode = 'prepare-and-tap' | 'autonomous' | 'read-only';

export interface SecretaryNodeConfig {
  enabled?: boolean;
  /** Local wall-clock briefing times ('HH:MM', 24h). */
  times?: string[];
  /** IANA timezone for briefings and calendar day boundaries. */
  timezone?: string;
  /** Enable internal idempotent briefing webhook scheduler. */
  schedulerEnabled?: boolean;
  /** Target webhook URL for scheduled briefings. */
  webhookUrl?: string;
  /** SecretRef or literal HMAC secret for briefing webhook. */
  webhookSecret?: string;
  /** Kokoro/TTS voice preset for `persona-secretary`. */
  ttsVoice?: string;
  /** Enable approval write adapters. Default false. */
  approvalsWriteEnabled?: boolean;
  /** Dry-run mode for approval write adapters. Default true. */
  approvalsDryRun?: boolean;
  /** Bidirectional CalDAV sync configuration. */
  caldav?: CalDavSyncConfig;
  /** Optional single read-only .ics feed URL for quick editor setup. */
  icsFeedUrl?: string;
  /** Default scope minted when a secretary chat requests none (Phase 1c). Default 'personal'. */
  defaultScope?: string;
  /** Default per-task autonomy applied when minting manifests (Phase 1c). */
  autonomyPerTask?: Record<string, SecretaryAutonomyMode>;
  /** Idle threshold in minutes before debrief backlog items surface (Phase 1c). */
  debriefIdleThresholdMinutes?: number;
  /** Enable automatic daily per-scope memory retention during maintenance ticks (Phase 1c). */
  autoRetentionEnabled?: boolean;
}

export const WATCHTALK_SECRETARY_KEY_SCOPES = [
  'chat',
  'audio',
  'report',
  'delegate',
  'calendar',
  'reminders',
  'domain-write',
  'voice',
  'persona:secretary',
] as const;

export const CODER_AGENT_KEY_SCOPES = [
  'chat',
  'mcp',
  'persona:coder',
  'domain:code',
] as const;

export const DESIGNER_AGENT_KEY_SCOPES = [
  'chat',
  'images',
  'mockup',
  'persona:designer',
  'domain:design',
] as const;

export const SECRETARY_DOMAIN_SCOPES = [
  'domain:code',
  'domain:design',
  'domain:projects',
  'domain:health',
  'domain:finance',
  'domain:farm',
  'domain:grants',
] as const;

export const VOICE_APPROVABLE_ACTION_KINDS = [
  'file-issue',
  'run-report',
  'delegate-work',
  'reminder-complete',
] as const;

export const TAP_ONLY_ACTION_KINDS = [
  'merge',
  'github-merge-pr',
  'deploy',
  'payment',
  'publish',
  'health-write',
  'finance-write',
  'close-delegation',
  'openproject-work-package',
] as const;

export const DEFAULT_SECRETARY_NODE_CONFIG: SecretaryNodeConfig = {
  enabled: true,
  times: ['08:00', '17:30'],
  timezone: 'UTC',
  schedulerEnabled: false,
  webhookUrl: '',
  webhookSecret: '',
  ttsVoice: 'af_bella',
  approvalsWriteEnabled: false,
  approvalsDryRun: true,
  caldav: {
    enabled: false,
    collectionUrl: '',
    username: '',
    password: '',
    writeEnabled: false,
    autoPush: false,
  },
  icsFeedUrl: '',
};
