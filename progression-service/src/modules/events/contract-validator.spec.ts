import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('validates all progression-related contracts', () => {
    const okCleared = validator.validate('level.cleared', {
      event_id: 'ev_1',
      type: 'level.cleared',
      version: 1,
      occurred_at: '2026-12-09T10:00:00Z',
      producer: 'progression-service',
      trace_id: 'tr_1',
      payload: {
        user_id: 'u_1',
        level: 1,
        activity_id: 'act_1',
        coin_reward: 20,
      },
    });
    expect(okCleared).toEqual({ valid: true });

    const okVerified = validator.validate('activity.verified', {
      event_id: 'ev_2',
      type: 'activity.verified',
      version: 1,
      occurred_at: '2026-12-09T10:00:00Z',
      producer: 'verification-service',
      trace_id: 'tr_2',
      payload: {
        activity_id: 'act_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-09T09:50:00Z',
        distance_m: 1500,
        duration_s: 450,
        avg_pace_s_per_km: 300,
        best_km_s: 290,
        splits: [290],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
    });
    expect(okVerified).toEqual({ valid: true });
  });

  it('rejects invalid payloads and unknown event types', () => {
    const bad = validator.validate('level.cleared', {
      event_id: 'ev_1',
      type: 'level.cleared',
      version: 1,
      occurred_at: '2026-12-09T10:00:00Z',
      producer: 'wallet-service',
      trace_id: 'tr_1',
      payload: { user_id: 'u_1', level: 0, activity_id: 'act_1', coin_reward: -1 },
    });
    expect(bad.valid).toBe(false);

    const unknown = validator.validate('nonexistent.event', {});
    expect(unknown.valid).toBe(false);
  });
});
