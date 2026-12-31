import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('validates canonical activity.submitted, activity.verified, and activity.flagged envelopes', () => {
    const submitted = {
      event_id: 'ev_sub_1',
      type: 'activity.submitted',
      version: 1,
      occurred_at: '2026-12-01T06:30:00.000Z',
      producer: 'activity-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        source: 'gps',
        started_at: '2026-12-01T06:00:00.000Z',
        ended_at: '2026-12-01T06:25:00.000Z',
        distance_m: 5000,
        reported_distance_m: 5000,
        computed_distance_m: 5000,
        duration_s: 1500,
        steps: 4100,
        avg_pace_s_per_km: 300,
        splits: [300, 300, 300, 300, 300],
        point_count: 150,
        dropped_points: 0,
        device: { model: 'Pixel 8', app_version: '1.0.0', mock_location: false },
        room_id: null,
        track_available: true,
      },
    };
    expect(validator.validate('activity.submitted', submitted)).toEqual({ valid: true });

    const verified = {
      event_id: 'ev_a_1_verified',
      type: 'activity.verified',
      version: 1,
      occurred_at: '2026-12-01T06:30:01.000Z',
      producer: 'verification-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-01T06:00:00.000Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        best_km_s: 300,
        splits: [300, 300, 300, 300, 300],
        room_id: null,
        risk_level: 'low',
        config_version: 1,
        source: 'auto',
      },
    };
    expect(validator.validate('activity.verified', verified)).toEqual({ valid: true });

    const flagged = {
      event_id: 'ev_a_1_flagged',
      type: 'activity.flagged',
      version: 1,
      occurred_at: '2026-12-01T06:30:01.000Z',
      producer: 'verification-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-01T06:00:00.000Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        risk_level: 'medium',
        config_version: 1,
      },
    };
    expect(validator.validate('activity.flagged', flagged)).toEqual({ valid: true });

    const rejected = {
      event_id: 'ev_a_1_rejected',
      type: 'activity.rejected',
      version: 1,
      occurred_at: '2026-12-01T06:35:00.000Z',
      producer: 'verification-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-01T06:00:00.000Z',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
        room_id: 'room_1',
        risk_level: 'high',
        config_version: 1,
        review_id: 'rv_1',
        source: 'review',
      },
    };
    expect(validator.validate('activity.rejected', rejected)).toEqual({ valid: true });
  });

  it('rejects unknown event type and missing required fields', () => {
    expect(validator.validate('unknown.event', {}).valid).toBe(false);
    const bad = validator.validate('activity.flagged', {
      event_id: 'ev_1',
      type: 'activity.flagged',
    });
    expect(bad.valid).toBe(false);
  });
});
