import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('validates valid envelopes for consumed and published wallet contracts', () => {
    expect(
      validator.validate('activity.verified', {
        event_id: 'ev_1',
        type: 'activity.verified',
        version: 1,
        occurred_at: '2026-12-09T08:00:00Z',
        producer: 'verification-service',
        trace_id: 'tr_1',
        payload: {
          activity_id: 'a_1',
          owner_id: 'u_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-09T07:30:00Z',
          distance_m: 5000,
          duration_s: 1500,
          avg_pace_s_per_km: 300,
          best_km_s: 280,
          splits: [295, 300, 305],
          room_id: null,
          risk_level: 'low',
          config_version: 1,
          source: 'auto',
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('coins.credited', {
        event_id: 'ev_2',
        type: 'coins.credited',
        version: 1,
        occurred_at: '2026-12-09T08:00:00Z',
        producer: 'wallet-service',
        trace_id: 'tr_1',
        payload: {
          user_id: 'u_1',
          owner_type: 'user',
          amount: 40,
          reason: 'run_verified',
          ref_id: 'a_1',
          ledger_id: 'l_1',
          balance: 40,
        },
      }),
    ).toEqual({ valid: true });
  });

  it('rejects activity.flagged missing measurements and unknown event types', () => {
    const flaggedBad = validator.validate('activity.flagged', {
      event_id: 'ev_3',
      type: 'activity.flagged',
      version: 1,
      occurred_at: '2026-12-09T08:00:00Z',
      producer: 'verification-service',
      trace_id: 'tr_2',
      payload: {
        activity_id: 'a_2',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        risk_level: 'high',
      },
    });
    expect(flaggedBad.valid).toBe(false);

    const unknown = validator.validate('unknown.event', {});
    expect(unknown.valid).toBe(false);

    expect(
      validator.validate('activity.rejected', {
        event_id: 'ev_rej_1',
        type: 'activity.rejected',
        version: 1,
        occurred_at: '2026-12-09T09:00:00Z',
        producer: 'verification-service',
        trace_id: 'tr_rej_1',
        payload: {
          activity_id: 'a_race_rej_1',
          owner_id: 'u_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-09T07:30:00Z',
          distance_m: 5000,
          duration_s: 1200,
          avg_pace_s_per_km: 240,
          room_id: 'rm_1',
          risk_level: 'high',
          config_version: 1,
          review_id: 'rev_1',
          source: 'review',
        },
      }),
    ).toEqual({ valid: true });
  });
});
