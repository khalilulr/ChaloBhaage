import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  const makeEnvelope = (type: string, producer: string, payload: Record<string, unknown>) => ({
    event_id: 'ev_contract_1',
    type,
    version: 1,
    occurred_at: '2026-12-10T09:00:00Z',
    producer,
    trace_id: 'tr_contract_1',
    payload,
  });

  it('accepts valid payloads for all 10 consumed and published contracts', () => {
    const samples: Array<[string, unknown]> = [
      [
        'activity.verified',
        makeEnvelope('activity.verified', 'verification-service', {
          activity_id: 'act_1',
          owner_id: 'usr_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-10T08:00:00Z',
          distance_m: 5000,
          duration_s: 1500,
          avg_pace_s_per_km: 300,
          best_km_s: 280,
          splits: [300, 300],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        }),
      ],
      [
        'activity.flagged',
        makeEnvelope('activity.flagged', 'verification-service', {
          activity_id: 'act_2',
          owner_id: 'gst_1',
          owner_type: 'guest',
          type: 'run',
          started_at: '2026-12-10T08:00:00Z',
          distance_m: 5000,
          duration_s: 900,
          avg_pace_s_per_km: 180,
          risk_level: 'high',
          config_version: 1,
        }),
      ],
      [
        'activity.rejected',
        makeEnvelope('activity.rejected', 'verification-service', {
          activity_id: 'act_2',
          owner_id: 'usr_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-10T08:00:00Z',
          distance_m: 5000,
          duration_s: 900,
          avg_pace_s_per_km: 180,
          room_id: 'rm_1',
          risk_level: 'high',
          config_version: 1,
          review_id: 'rev_1',
          source: 'review',
        }),
      ],
      [
        'room.results_updated',
        makeEnvelope('room.results_updated', 'room-service', {
          room_id: 'rm_1',
          results_version: 2,
          reason: 'runner_disqualified',
          trigger_activity_id: 'act_2',
          trigger_subject_id: 'usr_2',
          podium_ids: ['m_1'],
          affected_members: [
            {
              member_id: 'm_1',
              subject_id: 'usr_1',
              subject_type: 'user',
              previous_rank: 2,
              new_rank: 1,
              disqualified: false,
              restored: false,
              verification_state: 'verified',
            },
          ],
        }),
      ],
      [
        'appeal.resolved',
        makeEnvelope('appeal.resolved', 'verification-service', {
          appeal_id: 'apl_1',
          activity_id: 'act_2',
          user_id: 'usr_1',
          outcome: 'overturned',
        }),
      ],
      [
        'level.cleared',
        makeEnvelope('level.cleared', 'progression-service', {
          user_id: 'usr_1',
          level: 3,
          activity_id: 'act_1',
          coin_reward: 100,
        }),
      ],
      [
        'rank.changed',
        makeEnvelope('rank.changed', 'progression-service', {
          user_id: 'usr_1',
          type: 'run',
          tier: 'Gold',
        }),
      ],
      [
        'badge.awarded',
        makeEnvelope('badge.awarded', 'progression-service', {
          user_id: 'usr_1',
          badge_id: 'badge_first_run',
        }),
      ],
      [
        'user.levels_blocked.changed',
        makeEnvelope('user.levels_blocked.changed', 'verification-service', {
          user_id: 'usr_1',
          blocked: true,
          blocked_until: null,
        }),
      ],
      [
        'account.merged',
        makeEnvelope('account.merged', 'identity-service', {
          merge_id: 'm_1',
          guest_id: 'gst_1',
          user_id: 'usr_1',
        }),
      ],
      [
        'subject.deleted',
        makeEnvelope('subject.deleted', 'identity-service', {
          subject_id: 'gst_1',
          subject_type: 'guest',
        }),
      ],
      [
        'account.merge.acked',
        makeEnvelope('account.merge.acked', 'notification-service', {
          merge_id: 'm_1',
          service: 'notification',
        }),
      ],
    ];

    for (const [eventType, envelope] of samples) {
      expect(validator.validate(eventType, envelope)).toEqual({ valid: true });
    }
  });

  it('rejects malformed payloads and unknown event types', () => {
    const missingFields = makeEnvelope('badge.awarded', 'progression-service', {
      user_id: 'usr_1',
    });
    expect(validator.validate('badge.awarded', missingFields).valid).toBe(false);
    expect(validator.validate('unknown.event', missingFields).valid).toBe(false);
  });
});
