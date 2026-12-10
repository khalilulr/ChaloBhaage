import { TemplatesConfig } from '../common/config/templates-config.types';

export const NOTIFICATION_EVENT_KINDS = [
  'activity.verified',
  'activity.flagged',
  'appeal.resolved',
  'level.cleared',
  'rank.changed',
  'badge.awarded',
  'user.levels_blocked.changed',
] as const;

export type NotificationKind = (typeof NOTIFICATION_EVENT_KINDS)[number];

export const GUEST_ALLOWED_KINDS: ReadonlySet<NotificationKind> = new Set<NotificationKind>([
  'activity.verified',
  'activity.flagged',
]);

export type SubjectType = 'guest' | 'user';

export interface DomainEventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id: string;
  payload: T;
}

export interface RenderedNotificationPayload {
  title: string;
  body: string;
  data: Record<string, string>;
}

export interface MappedNotification {
  subject_id: string;
  subject_type: SubjectType;
  kind: NotificationKind;
  event_id: string;
  payload: RenderedNotificationPayload;
}

export type NotificationSkipReason =
  'unsupported_event' | 'guest_ineligible' | 'missing_recipient' | 'invalid_payload';

export type NotificationMappingDecision =
  | {
      action: 'enqueue';
      notification: MappedNotification;
    }
  | {
      action: 'skip';
      reason: NotificationSkipReason;
    };

export function interpolateTemplate(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      return String(vars[key]);
    }
    return match;
  });
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function skip(reason: NotificationSkipReason): NotificationMappingDecision {
  return { action: 'skip', reason };
}

function enqueue(notification: MappedNotification): NotificationMappingDecision {
  return { action: 'enqueue', notification };
}

export function isNotificationKind(value: string): value is NotificationKind {
  return (NOTIFICATION_EVENT_KINDS as readonly string[]).includes(value);
}

/**
 * Pure event-to-push mapping following ChaloBhaage notification rules:
 * - Guests receive pushes only for activity.verified and activity.flagged.
 * - activity.flagged never includes any flag reason or risk level.
 * - appeal.resolved produces a neutral message with no outcome leaked.
 */
export function mapEventToNotification(
  envelope: DomainEventEnvelope,
  templatesConfig: TemplatesConfig,
): NotificationMappingDecision {
  if (!isNotificationKind(envelope.type)) {
    return skip('unsupported_event');
  }

  const eventId = asNonEmptyString(envelope.event_id);
  if (!eventId) {
    return skip('invalid_payload');
  }

  const payload = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {};

  switch (envelope.type) {
    case 'activity.verified': {
      const ownerId = asNonEmptyString(payload.owner_id);
      const ownerType =
        payload.owner_type === 'guest' || payload.owner_type === 'user' ? payload.owner_type : null;
      if (!ownerId || !ownerType) {
        return skip('missing_recipient');
      }

      const tpl = templatesConfig.templates['activity.verified'];
      const activityId = asNonEmptyString(payload.activity_id);
      const data: Record<string, string> = { kind: 'activity.verified' };
      if (activityId) {
        data.activity_id = activityId;
      }

      return enqueue({
        subject_id: ownerId,
        subject_type: ownerType,
        kind: 'activity.verified',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: tpl.body,
          data,
        },
      });
    }

    case 'activity.flagged': {
      const ownerId = asNonEmptyString(payload.owner_id);
      const ownerType =
        payload.owner_type === 'guest' || payload.owner_type === 'user' ? payload.owner_type : null;
      if (!ownerId || !ownerType) {
        return skip('missing_recipient');
      }

      const tpl = templatesConfig.templates['activity.flagged'];
      const activityId = asNonEmptyString(payload.activity_id);
      // Never include risk_level or any flagging reason in the notification.
      const data: Record<string, string> = { kind: 'activity.flagged' };
      if (activityId) {
        data.activity_id = activityId;
      }

      return enqueue({
        subject_id: ownerId,
        subject_type: ownerType,
        kind: 'activity.flagged',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: tpl.body,
          data,
        },
      });
    }

    case 'appeal.resolved': {
      if (payload.owner_type === 'guest') {
        return skip('guest_ineligible');
      }
      const userId = asNonEmptyString(payload.user_id);
      if (!userId) {
        return skip('missing_recipient');
      }

      const tpl = templatesConfig.templates['appeal.resolved'];
      const appealId = asNonEmptyString(payload.appeal_id);
      const activityId = asNonEmptyString(payload.activity_id);
      // Neutral for both outcomes (overturned/upheld): never expose outcome.
      const data: Record<string, string> = { kind: 'appeal.resolved' };
      if (appealId) {
        data.appeal_id = appealId;
      }
      if (activityId) {
        data.activity_id = activityId;
      }

      return enqueue({
        subject_id: userId,
        subject_type: 'user',
        kind: 'appeal.resolved',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: tpl.body,
          data,
        },
      });
    }

    case 'level.cleared': {
      if (payload.owner_type === 'guest') {
        return skip('guest_ineligible');
      }
      const userId = asNonEmptyString(payload.user_id);
      if (!userId) {
        return skip('missing_recipient');
      }
      if (
        typeof payload.level !== 'number' ||
        !Number.isInteger(payload.level) ||
        payload.level < 1
      ) {
        return skip('invalid_payload');
      }

      const tpl = templatesConfig.templates['level.cleared'];
      const activityId = asNonEmptyString(payload.activity_id);
      const data: Record<string, string> = {
        kind: 'level.cleared',
        level: String(payload.level),
      };
      if (activityId) {
        data.activity_id = activityId;
      }

      return enqueue({
        subject_id: userId,
        subject_type: 'user',
        kind: 'level.cleared',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: interpolateTemplate(tpl.body, { level: payload.level }),
          data,
        },
      });
    }

    case 'rank.changed': {
      if (payload.owner_type === 'guest') {
        return skip('guest_ineligible');
      }
      const userId = asNonEmptyString(payload.user_id);
      if (!userId) {
        return skip('missing_recipient');
      }
      const tier = asNonEmptyString(payload.tier);
      if (!tier) {
        return skip('invalid_payload');
      }

      const tpl = templatesConfig.templates['rank.changed'];
      const activityType = asNonEmptyString(payload.type);
      const data: Record<string, string> = {
        kind: 'rank.changed',
        tier,
      };
      if (activityType) {
        data.activity_type = activityType;
      }

      return enqueue({
        subject_id: userId,
        subject_type: 'user',
        kind: 'rank.changed',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: interpolateTemplate(tpl.body, { tier }),
          data,
        },
      });
    }

    case 'badge.awarded': {
      if (payload.owner_type === 'guest') {
        return skip('guest_ineligible');
      }
      const userId = asNonEmptyString(payload.user_id);
      if (!userId) {
        return skip('missing_recipient');
      }

      const tpl = templatesConfig.templates['badge.awarded'];
      const badgeId = asNonEmptyString(payload.badge_id);
      const data: Record<string, string> = { kind: 'badge.awarded' };
      if (badgeId) {
        data.badge_id = badgeId;
      }

      return enqueue({
        subject_id: userId,
        subject_type: 'user',
        kind: 'badge.awarded',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: tpl.body,
          data,
        },
      });
    }

    case 'user.levels_blocked.changed': {
      if (payload.owner_type === 'guest') {
        return skip('guest_ineligible');
      }
      const userId = asNonEmptyString(payload.user_id);
      if (!userId) {
        return skip('missing_recipient');
      }
      if (typeof payload.blocked !== 'boolean') {
        return skip('invalid_payload');
      }

      const branch = payload.blocked ? 'true' : 'false';
      const tpl = templatesConfig.templates['user.levels_blocked.changed'][branch];

      return enqueue({
        subject_id: userId,
        subject_type: 'user',
        kind: 'user.levels_blocked.changed',
        event_id: eventId,
        payload: {
          title: tpl.title,
          body: tpl.body,
          data: {
            kind: 'user.levels_blocked.changed',
            blocked: branch,
          },
        },
      });
    }
  }
}
