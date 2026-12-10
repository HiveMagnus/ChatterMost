// Suite audit export: HiveAuditRecord v1 pages over ChatterMost's audit log, read by Cindertrace.
import {
  auditDetails,
  auditExportPage,
  auditRecordId,
  encodeAuditCursor,
  type AuditExportQuery,
  type HiveAuditPage,
  type HiveAuditRecord
} from '@hivemagnus/hive-common/audit';
import type { AuditLogRecord, UserRecord } from './domain.js';

export const AUDIT_EXPORT_PATH = '/api/v1/audit/export';
const PRODUCT = 'chattermost';

/** Who a stored actor id is, for the record's actor type and display name. */
export type AuditActorLookup = (userId: string) => Pick<UserRecord, 'username' | 'isBot'> | undefined;

type Mapping = {
  /** The suite action name. */
  action: string;
  /** The kind of thing the stored target id names; no target when absent. */
  target?: string;
  /** Records whose outcome is always a failure. */
  failure?: true;
  /** Sign-in records keep the client address in `client_address`. */
  signIn?: true;
};

/**
 * The stored actions exported: sign-ins, sessions and tokens, accounts and bots, administration,
 * supervision, invitations, webhooks and channel or team permissions. Posts, reactions, files,
 * emoji, profile images, push notifications and retention sweeps stay out: they are content
 * activity, not security actions. Sign-in actions take the suite's `session.*` names; the rest
 * keep the names ChatterMost stores, so the export reads the same as the admin log.
 */
const ACTIONS: Record<string, Mapping> = {
  'login.success': { action: 'session.login', target: 'session', signIn: true },
  'login.failure': { action: 'session.login_failed', target: 'session', failure: true, signIn: true },
  logout: { action: 'session.logout', target: 'session', signIn: true },
  'sessions.revoked': { action: 'sessions.revoked', target: 'user' },
  'admin.session_revocation': { action: 'admin.session_revocation', target: 'user' },
  'password.changed': { action: 'password.changed', target: 'user' },
  'token.creation': { action: 'token.creation', target: 'personal_access_token' },
  'user.created': { action: 'user.created', target: 'user' },
  'user.updated': { action: 'user.updated', target: 'user' },
  'user.hive_provisioned': { action: 'user.hive_provisioned', target: 'user' },
  'bot.created': { action: 'bot.created', target: 'bot' },
  'bot.provisioned': { action: 'bot.provisioned', target: 'bot' },
  'bot.identity_updated': { action: 'bot.identity_updated', target: 'bot' },
  'bot.token_regenerated': { action: 'bot.token_regenerated', target: 'bot' },
  'bot.token_binding_removed': { action: 'bot.token_binding_removed', target: 'bot' },
  'admin.user.deactivated': { action: 'admin.user.deactivated', target: 'user' },
  'admin.user.reactivated': { action: 'admin.user.reactivated', target: 'user' },
  'admin.user.exported': { action: 'admin.user.exported', target: 'user' },
  'admin.user.erased': { action: 'admin.user.erased', target: 'user' },
  'admin.config_changed': { action: 'admin.config_changed', target: 'config' },
  'admin.setting_changed': { action: 'admin.setting_changed', target: 'setting' },
  'admin.test_artifacts.cleanup': { action: 'admin.test_artifacts.cleanup' },
  'supervision.policy_changed': { action: 'supervision.policy_changed', target: 'supervision_policy' },
  'agent.registry_changed': { action: 'agent.registry_changed', target: 'agent' },
  'moderator.approved': { action: 'moderator.approved', target: 'post' },
  'moderator.rejected': { action: 'moderator.rejected', target: 'post' },
  'invite.created': { action: 'invite.created', target: 'invite' },
  'invite.revoked': { action: 'invite.revoked', target: 'invite' },
  'invite.redeemed': { action: 'invite.redeemed', target: 'invite' },
  'webhook.incoming.created': { action: 'webhook.incoming.created', target: 'incoming_webhook' },
  'webhook.incoming.updated': { action: 'webhook.incoming.updated', target: 'incoming_webhook' },
  'webhook.incoming.rotated': { action: 'webhook.incoming.rotated', target: 'incoming_webhook' },
  'webhook.incoming.deleted': { action: 'webhook.incoming.deleted', target: 'incoming_webhook' },
  'webhook.outgoing.created': { action: 'webhook.outgoing.created', target: 'outgoing_webhook' },
  'webhook.outgoing.updated': { action: 'webhook.outgoing.updated', target: 'outgoing_webhook' },
  'webhook.outgoing.token_regenerated': { action: 'webhook.outgoing.token_regenerated', target: 'outgoing_webhook' },
  'webhook.outgoing.deleted': { action: 'webhook.outgoing.deleted', target: 'outgoing_webhook' },
  'channel.retention_changed': { action: 'channel.retention_changed', target: 'channel' },
  'channel.agent_policy_changed': { action: 'channel.agent_policy_changed', target: 'channel' },
  'channel.created': { action: 'channel.created', target: 'channel' },
  'channel.deleted': { action: 'channel.deleted', target: 'channel' },
  'team.member_added': { action: 'team.member_added', target: 'user' },
  'team.member_removed': { action: 'team.member_removed', target: 'user' },
  'channel.member_added': { action: 'channel.member_added', target: 'user' },
  'channel.member_removed': { action: 'channel.member_removed', target: 'user' },
  'team.member_roles_changed': { action: 'team.member_roles_changed', target: 'user' },
  'import.mattermost_archive': { action: 'import.mattermost_archive' },
  'slash_command.creation_rejected': { action: 'slash_command.creation_rejected', failure: true }
};

/** Whether a stored action is part of the export. */
export const isExportedAction = (action: string): boolean => Object.hasOwn(ACTIONS, action);

/**
 * The stored metadata keys an export record may carry. Everything else is left out: message
 * text, file names, usernames people typed and request digests never leave ChatterMost.
 */
const DETAIL_KEYS = new Set([
  'reason', 'outcome', 'status', 'role', 'roles', 'permission', 'channel_id', 'channel_type', 'team_id',
  'enabled', 'label_changed', 'keys', 'callback_hosts', 'trigger', 'authority', 'operation_id', 'parent_operation_id',
  'retention_days', 'old_retention_days', 'new_retention_days', 'lifecycle_state',
  'users', 'channels', 'direct_channels', 'posts', 'replies', 'reactions', 'files'
]);
/** Bot names are configuration, not personal data: kept on bot records only. */
const BOT_DETAIL_KEYS = new Set(['username']);

function details(entry: AuditLogRecord, mapping: Mapping): Record<string, string | number | boolean | null> {
  const isBot = mapping.target === 'bot';
  const kept = Object.fromEntries(
    Object.entries(entry.metadata).filter(([key]) => DETAIL_KEYS.has(key) || (isBot && BOT_DETAIL_KEYS.has(key)))
  );
  if (mapping.signIn && entry.ip) kept.client_address = entry.ip;
  return auditDetails(kept);
}

/** Map one stored audit entry to a HiveAuditRecord; undefined when it is not exported. */
export function auditRecord(entry: AuditLogRecord, actorOf: AuditActorLookup): HiveAuditRecord | undefined {
  const mapping = ACTIONS[entry.action];
  if (!mapping) return undefined;
  const actorId = entry.actorUserId;
  const known = actorId ? actorOf(actorId) : undefined;
  // A refused sign-in for an unknown account names no one: the name that was tried is never stored.
  const actor = actorId
    ? { type: known?.isBot ? ('agent' as const) : ('user' as const), id: actorId, ...(known?.username ? { displayName: known.username } : {}) }
    : mapping.signIn
      ? { type: 'user' as const, id: 'unknown' }
      : { type: 'system' as const, id: 'chattermost' };
  const target = mapping.target ? { type: mapping.target, ...(entry.targetId && !mapping.signIn ? { id: entry.targetId } : {}) } : undefined;
  return {
    id: auditRecordId(PRODUCT, entry.exportSequence),
    product: PRODUCT,
    occurredAt: new Date(entry.createAt).toISOString(),
    action: mapping.action,
    outcome: mapping.failure ? 'failure' : 'success',
    actor,
    ...(target ? { target } : {}),
    details: details(entry, mapping)
  };
}

/** What a request for one export page gets. */
export type ChatAuditExportResult =
  | { kind: 'page'; page: HiveAuditPage }
  /** The cursor is older than the security entries still kept: answer 410 with the earliest cursor to resume from. */
  | { kind: 'expired'; earliestCursor: string }
  /** The cursor is past the newest entry (a store restored from an older backup): answer 400. */
  | { kind: 'ahead' };

/**
 * One export page, oldest first by export sequence. `window` is the retained audit log (any
 * order), the newest export sequence and the export floor: the highest sequence of a security
 * entry no longer kept. A cursor below the floor would skip security entries, so it is refused
 * as expired rather than resumed past the gap; a cursor past the newest entry is refused too.
 */
export function chatAuditExportPage(
  window: { entries: readonly AuditLogRecord[]; sequence: number; floor: number },
  query: AuditExportQuery,
  actorOf: AuditActorLookup,
  hooks: { onDropped?: (count: number) => void } = {}
): ChatAuditExportResult {
  const after = typeof query.after?.id === 'number' ? query.after.id : 0;
  if (query.after) {
    if (after > window.sequence) return { kind: 'ahead' };
    if (after < window.floor) return { kind: 'expired', earliestCursor: encodeAuditCursor({ id: window.floor }) };
  }
  const rows = window.entries
    .filter((entry) => entry.exportSequence > after && isExportedAction(entry.action))
    .sort((left, right) => left.exportSequence - right.exportSequence);
  return {
    kind: 'page',
    page: auditExportPage(rows, {
      limit: query.limit,
      toRecord: (entry) => auditRecord(entry, actorOf),
      position: (entry) => ({ id: entry.exportSequence }),
      ...(hooks.onDropped ? { onDropped: hooks.onDropped } : {})
    })
  };
}
