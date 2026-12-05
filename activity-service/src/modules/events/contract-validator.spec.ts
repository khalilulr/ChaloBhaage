import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService (Event JSON Schemas)', () => {
  const validator = new ContractValidatorService();
  const baseEnvelope = {
    event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
    version: 1,
    occurred_at: '2026-12-03T10:00:00.000Z',
    producer: 'verification-service',
    trace_id: 'trace-contract-1',
  };

  it('validates outgoing activity.submitted and account.merge.acked strictly', () => {
    expect(
      validator.validate('activity.submitted', {
        ...baseEnvelope,
        type: 'activity.submitted',
        producer: 'activity-service',
        payload: {
          activity_id: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
          owner_id: 'u_123',
          owner_type: 'user',
          activity_type: 'run',
          started_at: '2026-12-03T09:00:00.000Z',
          ended_at: '2026-12-03T09:30:00.000Z',
          duration_s: 1800,
          distance_m: 5000,
          computed_distance_m: 5000,
          reported_distance_m: 5050,
          steps: null,
          source: null,
          room_id: 'room_weekly_5k',
          point_count: 150,
          dropped_points: 2,
          splits: [
            { km: 1, seconds: 355 },
            { km: 2, seconds: 360 },
          ],
          device: {
            model: 'Pixel 8',
            app_version: '1.4.0',
            mock_location: false,
          },
          track_available: true,
          track_ref: 'tracks/2026/12/a_01JDP9X8T3M4K7V6Q2W5N1Z8YR.json.gz',
          polyline: '_p~iF~ps|U',
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('activity.submitted', {
        ...baseEnvelope,
        type: 'activity.submitted',
        producer: 'activity-service',
        payload: {
          activity_id: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
          owner_id: 'u_123',
          activity_type: 'run',
          started_at: '2026-12-03T09:00:00.000Z',
          ended_at: '2026-12-03T09:30:00.000Z',
          duration_s: 1800,
        },
      }).valid,
    ).toBe(false);

    expect(
      validator.validate('account.merge.acked', {
        ...baseEnvelope,
        type: 'account.merge.acked',
        producer: 'activity-service',
        payload: {
          merge_id: 'm_01',
          service: 'activity',
        },
      }),
    ).toEqual({ valid: true });

    const extraFieldOut = validator.validate('account.merge.acked', {
      ...baseEnvelope,
      type: 'account.merge.acked',
      producer: 'activity-service',
      payload: {
        merge_id: 'm_01',
        service: 'activity',
        unexpected: true,
      },
    });
    expect(extraFieldOut.valid).toBe(false);
  });

  it('accepts consumed example payloads with unknown extra fields and rejects missing required fields', () => {
    const consumedExamples: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'activity.verified',
        {
          ...baseEnvelope,
          type: 'activity.verified',
          payload: {
            activity_id: 'a_1',
            owner_id: 'u_1',
            risk_level: 'low',
            config_version: 1,
            extra_doc_field: 'allowed',
          },
        },
        { ...baseEnvelope, type: 'activity.verified', payload: {} },
      ],
      [
        'activity.flagged',
        {
          ...baseEnvelope,
          type: 'activity.flagged',
          payload: {
            activity_id: 'a_1',
            risk_level: 'medium',
            extra_flag: 123,
          },
        },
        { ...baseEnvelope, type: 'activity.flagged', payload: { risk_level: 'high' } },
      ],
      [
        'appeal.resolved',
        {
          ...baseEnvelope,
          type: 'appeal.resolved',
          payload: {
            appeal_id: 'ap_1',
            activity_id: 'a_1',
            user_id: 'u_1',
            outcome: 'overturned',
            reviewer_note_ignored: 'extra',
          },
        },
        {
          ...baseEnvelope,
          type: 'appeal.resolved',
          payload: { appeal_id: 'ap_1', activity_id: 'a_1', outcome: 'invalid' },
        },
      ],
      [
        'account.merged',
        {
          ...baseEnvelope,
          producer: 'identity-service',
          type: 'account.merged',
          payload: {
            merge_id: 'mr_1',
            guest_id: 'g_1',
            user_id: 'u_1',
            extra: true,
          },
        },
        {
          ...baseEnvelope,
          producer: 'identity-service',
          type: 'account.merged',
          payload: { merge_id: 'mr_1', guest_id: 'g_1' },
        },
      ],
      [
        'subject.deleted',
        {
          ...baseEnvelope,
          producer: 'identity-service',
          type: 'subject.deleted',
          payload: { subject_id: 'g_1', subject_type: 'guest', extra: 'ok' },
        },
        { ...baseEnvelope, producer: 'identity-service', type: 'subject.deleted', payload: {} },
      ],
      [
        'coins.credited',
        {
          ...baseEnvelope,
          producer: 'wallet-service',
          type: 'coins.credited',
          payload: { ref_id: 'a_1', amount: 40, user_id: 'u_1', balance: 200 },
        },
        {
          ...baseEnvelope,
          producer: 'wallet-service',
          type: 'coins.credited',
          payload: { ref_id: 'a_1', amount: -5, user_id: 'u_1' },
        },
      ],
      [
        'level.cleared',
        {
          ...baseEnvelope,
          producer: 'progression-service',
          type: 'level.cleared',
          payload: { user_id: 'u_1', level: 3, activity_id: 'a_1', badge: 'gold' },
        },
        {
          ...baseEnvelope,
          producer: 'progression-service',
          type: 'level.cleared',
          payload: { user_id: 'u_1', level: 0, activity_id: 'a_1' },
        },
      ],
    ];

    for (const [eventType, validMsg, invalidMsg] of consumedExamples) {
      expect(validator.validate(eventType, validMsg)).toEqual({ valid: true });
      const badRes = validator.validate(eventType, invalidMsg);
      expect(badRes.valid).toBe(false);
    }
  });
});
