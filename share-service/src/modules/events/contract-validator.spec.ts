import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('accepts valid subject.deleted, activity.flagged, and appeal.resolved v1 events', () => {
    expect(
      validator.validate('subject.deleted', {
        event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
        type: 'subject.deleted',
        version: 1,
        occurred_at: '2026-12-10T10:00:00.000Z',
        producer: 'identity-service',
        trace_id: 'tr_123',
        payload: {
          subject_id: 'u_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
          subject_type: 'user',
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('activity.flagged', {
        event_id: 'ev_flag_1',
        type: 'activity.flagged',
        version: 1,
        occurred_at: '2026-12-10T10:05:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_124',
        payload: {
          activity_id: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
          owner_id: 'u_1',
          owner_type: 'user',
          type: 'run',
          started_at: '2026-12-10T05:00:00.000Z',
          distance_m: 4000,
          duration_s: 700,
          avg_pace_s_per_km: 175,
          risk_level: 'high',
          config_version: 1,
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('appeal.resolved', {
        event_id: 'ev_app_1',
        type: 'appeal.resolved',
        version: 1,
        occurred_at: '2026-12-10T11:00:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_125',
        payload: {
          appeal_id: 'ap_1',
          activity_id: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
          user_id: 'u_1',
          outcome: 'upheld',
        },
      }),
    ).toEqual({ valid: true });
  });

  it('rejects malformed payloads', () => {
    expect(
      validator.validate('subject.deleted', {
        event_id: 'ev_1',
        type: 'subject.deleted',
        version: 1,
        occurred_at: '2026-12-10T10:00:00.000Z',
        producer: 'identity-service',
        trace_id: 'tr_123',
        payload: {
          subject_id: '',
          subject_type: 'admin',
        },
      }).valid,
    ).toBe(false);

    expect(
      validator.validate('appeal.resolved', {
        event_id: 'ev_2',
        type: 'appeal.resolved',
        version: 1,
        occurred_at: '2026-12-10T10:00:00.000Z',
        producer: 'verification-service',
        trace_id: 'tr_123',
        payload: {
          appeal_id: 'ap_1',
          activity_id: 'a_1',
          user_id: 'u_1',
          outcome: 'invalid_outcome',
        },
      }).valid,
    ).toBe(false);
  });
});
