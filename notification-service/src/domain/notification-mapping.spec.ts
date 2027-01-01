import * as fs from 'fs';
import * as path from 'path';
import { TemplatesConfig } from '../common/config/templates-config.types';
import { validateTemplatesConfig } from '../common/config/templates-config.provider';
import {
  DomainEventEnvelope,
  interpolateTemplate,
  mapEventToNotification,
  mapEventToNotifications,
} from './notification-mapping';

describe('Pure Event-to-Notification Mapping', () => {
  const templatesPath = path.resolve(__dirname, '../../config/templates.json');
  const templates: TemplatesConfig = validateTemplatesConfig(
    JSON.parse(fs.readFileSync(templatesPath, 'utf-8')) as unknown,
  );

  const baseEnvelope = (
    type: string,
    payload: Record<string, unknown>,
    eventId = 'evt_01',
  ): DomainEventEnvelope => ({
    event_id: eventId,
    type,
    version: 1,
    occurred_at: '2026-12-10T09:00:00Z',
    producer: 'test-service',
    trace_id: 'tr_01',
    payload,
  });

  it('maps activity.verified for both user and guest recipients', () => {
    const userDecision = mapEventToNotification(
      baseEnvelope('activity.verified', {
        activity_id: 'act_1',
        owner_id: 'usr_1',
        owner_type: 'user',
        type: 'run',
      }),
      templates,
    );
    expect(userDecision).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_1',
        subject_type: 'user',
        kind: 'activity.verified',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'Run verified',
          data: { kind: 'activity.verified', activity_id: 'act_1' },
        },
      },
    });

    const guestDecision = mapEventToNotification(
      baseEnvelope('activity.verified', {
        activity_id: 'act_2',
        owner_id: 'gst_1',
        owner_type: 'guest',
        type: 'walk',
      }),
      templates,
    );
    expect(guestDecision.action).toBe('enqueue');
    if (guestDecision.action === 'enqueue') {
      expect(guestDecision.notification.subject_id).toBe('gst_1');
      expect(guestDecision.notification.subject_type).toBe('guest');
      expect(guestDecision.notification.payload.body).toBe('Run verified');
    }
  });

  it('maps activity.flagged for guests and users without ever exposing flag reason or risk level', () => {
    const decision = mapEventToNotification(
      baseEnvelope('activity.flagged', {
        activity_id: 'act_9',
        owner_id: 'gst_9',
        owner_type: 'guest',
        type: 'run',
        risk_level: 'high',
        avg_pace_s_per_km: 95,
      }),
      templates,
    );

    expect(decision).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'gst_9',
        subject_type: 'guest',
        kind: 'activity.flagged',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'Run needs review',
          data: { kind: 'activity.flagged', activity_id: 'act_9' },
        },
      },
    });
    const serialized = JSON.stringify(decision);
    expect(serialized).not.toContain('high');
    expect(serialized).not.toContain('risk_level');
    expect(serialized).not.toContain('pace');
  });

  it('maps appeal.resolved identically and neutrally for both overturned and upheld outcomes', () => {
    const overturned = mapEventToNotification(
      baseEnvelope(
        'appeal.resolved',
        {
          appeal_id: 'apl_1',
          activity_id: 'act_1',
          user_id: 'usr_1',
          outcome: 'overturned',
        },
        'evt_apl_1',
      ),
      templates,
    );
    const upheld = mapEventToNotification(
      baseEnvelope(
        'appeal.resolved',
        {
          appeal_id: 'apl_1',
          activity_id: 'act_1',
          user_id: 'usr_1',
          outcome: 'upheld',
        },
        'evt_apl_1',
      ),
      templates,
    );

    expect(overturned).toEqual(upheld);
    expect(overturned).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_1',
        subject_type: 'user',
        kind: 'appeal.resolved',
        event_id: 'evt_apl_1',
        payload: {
          title: 'ChaloBhaage',
          body: 'Your appeal has been reviewed. Open the app to see the result.',
          data: {
            kind: 'appeal.resolved',
            appeal_id: 'apl_1',
            activity_id: 'act_1',
          },
        },
      },
    });
    const serialized = JSON.stringify(overturned);
    expect(serialized).not.toContain('overturned');
    expect(serialized).not.toContain('upheld');
  });

  it('maps level.cleared, rank.changed, and badge.awarded using English templates', () => {
    const levelDecision = mapEventToNotification(
      baseEnvelope('level.cleared', {
        user_id: 'usr_2',
        level: 7,
        activity_id: 'act_7',
        coin_reward: 150,
      }),
      templates,
    );
    expect(levelDecision).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_2',
        subject_type: 'user',
        kind: 'level.cleared',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'Level 7 cleared',
          data: { kind: 'level.cleared', level: '7', activity_id: 'act_7' },
        },
      },
    });

    const rankDecision = mapEventToNotification(
      baseEnvelope('rank.changed', {
        user_id: 'usr_2',
        type: 'run',
        tier: 'Gold',
      }),
      templates,
    );
    expect(rankDecision).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_2',
        subject_type: 'user',
        kind: 'rank.changed',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'You reached Gold',
          data: { kind: 'rank.changed', tier: 'Gold', activity_type: 'run' },
        },
      },
    });

    const badgeDecision = mapEventToNotification(
      baseEnvelope('badge.awarded', {
        user_id: 'usr_2',
        badge_id: 'first_10k',
      }),
      templates,
    );
    expect(badgeDecision).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_2',
        subject_type: 'user',
        kind: 'badge.awarded',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'New badge',
          data: { kind: 'badge.awarded', badge_id: 'first_10k' },
        },
      },
    });
  });

  it('maps user.levels_blocked.changed for both true and false', () => {
    const blocked = mapEventToNotification(
      baseEnvelope('user.levels_blocked.changed', {
        user_id: 'usr_3',
        blocked: true,
        blocked_until: '2026-12-20T00:00:00Z',
      }),
      templates,
    );
    expect(blocked).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_3',
        subject_type: 'user',
        kind: 'user.levels_blocked.changed',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'Levels are unavailable for your account',
          data: { kind: 'user.levels_blocked.changed', blocked: 'true' },
        },
      },
    });

    const unblocked = mapEventToNotification(
      baseEnvelope('user.levels_blocked.changed', {
        user_id: 'usr_3',
        blocked: false,
        blocked_until: null,
      }),
      templates,
    );
    expect(unblocked).toEqual({
      action: 'enqueue',
      notification: {
        subject_id: 'usr_3',
        subject_type: 'user',
        kind: 'user.levels_blocked.changed',
        event_id: 'evt_01',
        payload: {
          title: 'ChaloBhaage',
          body: 'Levels are available again',
          data: { kind: 'user.levels_blocked.changed', blocked: 'false' },
        },
      },
    });
  });

  it('skips non-verified/flagged events for guests and skips unsupported or invalid events', () => {
    for (const kind of [
      'appeal.resolved',
      'level.cleared',
      'rank.changed',
      'badge.awarded',
      'user.levels_blocked.changed',
    ]) {
      const res = mapEventToNotification(
        baseEnvelope(kind, {
          user_id: 'gst_1',
          owner_type: 'guest',
          level: 2,
          tier: 'Silver',
          blocked: true,
        }),
        templates,
      );
      expect(res).toEqual({ action: 'skip', reason: 'guest_ineligible' });
    }

    expect(
      mapEventToNotification(baseEnvelope('coins.credited', { user_id: 'usr_1' }), templates),
    ).toEqual({ action: 'skip', reason: 'unsupported_event' });

    expect(
      mapEventToNotification(
        baseEnvelope('activity.verified', { activity_id: 'a1', owner_type: 'user' }),
        templates,
      ),
    ).toEqual({ action: 'skip', reason: 'missing_recipient' });

    expect(
      mapEventToNotification(
        baseEnvelope('level.cleared', { user_id: 'usr_1', level: 0 }),
        templates,
      ),
    ).toEqual({ action: 'skip', reason: 'invalid_payload' });

    expect(
      mapEventToNotification(
        baseEnvelope('activity.verified', { owner_id: 'usr_1', owner_type: 'user' }, ''),
        templates,
      ),
    ).toEqual({ action: 'skip', reason: 'invalid_payload' });

    expect(
      mapEventToNotification(
        baseEnvelope('activity.flagged', { owner_id: '', owner_type: 'user' }),
        templates,
      ),
    ).toEqual({ action: 'skip', reason: 'missing_recipient' });

    for (const kind of [
      'appeal.resolved',
      'level.cleared',
      'rank.changed',
      'badge.awarded',
      'user.levels_blocked.changed',
    ]) {
      expect(mapEventToNotification(baseEnvelope(kind, { user_id: '' }), templates)).toEqual({
        action: 'skip',
        reason: 'missing_recipient',
      });
    }

    expect(
      mapEventToNotification(
        baseEnvelope('rank.changed', { user_id: 'usr_1', tier: '' }),
        templates,
      ),
    ).toEqual({ action: 'skip', reason: 'invalid_payload' });

    expect(
      mapEventToNotification(
        baseEnvelope('user.levels_blocked.changed', { user_id: 'usr_1', blocked: 'yes' }),
        templates,
      ),
    ).toEqual({ action: 'skip', reason: 'invalid_payload' });

    expect(interpolateTemplate('Level {level} {missing}', { level: 3 })).toBe('Level 3 {missing}');
  });

  it('maps activity.rejected neutrally without leaking risk_level and maps room.results_updated per unique affected member', () => {
    const rejected = mapEventToNotification(
      baseEnvelope('activity.rejected', {
        activity_id: 'act_rej',
        owner_id: 'usr_1',
        owner_type: 'user',
        room_id: 'rm_1',
        risk_level: 'critical',
      }),
      templates,
    );
    expect(rejected.action).toBe('enqueue');
    if (rejected.action === 'enqueue') {
      expect(rejected.notification.kind).toBe('activity.rejected');
      expect(rejected.notification.payload.data).toEqual({
        kind: 'activity.rejected',
        activity_id: 'act_rej',
        room_id: 'rm_1',
      });
      const serialized = JSON.stringify(rejected);
      expect(serialized).not.toContain('critical');
    }

    const batch = mapEventToNotifications(
      baseEnvelope(
        'room.results_updated',
        {
          room_id: 'rm_9',
          results_version: 2,
          reason: 'runner_disqualified',
          podium_ids: ['m_2'],
          affected_members: [
            {
              member_id: 'm_1',
              subject_id: 'usr_1',
              subject_type: 'user',
              previous_rank: 1,
              new_rank: null,
              disqualified: true,
              restored: false,
              verification_state: 'disqualified',
            },
            {
              member_id: 'm_2',
              subject_id: 'usr_2',
              subject_type: 'user',
              previous_rank: 2,
              new_rank: 1,
              disqualified: false,
              restored: false,
              verification_state: 'verified',
            },
            {
              member_id: 'm_dup',
              subject_id: 'usr_2',
              subject_type: 'user',
              previous_rank: 2,
              new_rank: 1,
              disqualified: false,
              restored: false,
              verification_state: 'verified',
            },
          ],
        },
        'ev_room_upd_1',
      ),
      templates,
    );

    expect(batch.action).toBe('enqueue');
    if (batch.action === 'enqueue') {
      expect(batch.notifications).toHaveLength(2);
      expect(batch.notifications.map((n) => n.subject_id)).toEqual(['usr_1', 'usr_2']);
      expect(batch.notifications[1].payload.data).toEqual({
        kind: 'room.results_updated',
        room_id: 'rm_9',
        results_version: '2',
        reason: 'runner_disqualified',
        new_rank: '1',
        verification_state: 'verified',
      });
    }
  });
});
