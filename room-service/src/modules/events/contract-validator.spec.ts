import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('validates race.finished v1 event payload against schema', () => {
    const valid = validator.validate('race.finished', {
      event_id: 'ev_01JTEST000000000000000001',
      type: 'race.finished',
      version: 1,
      occurred_at: '2026-12-11T00:00:00.000Z',
      producer: 'room-service',
      trace_id: 'tr_1',
      payload: {
        room_id: 'rm_01JTEST000000000000000001',
        mode: 'distance',
        results: [
          {
            member_id: 'mb_01JTEST000000000000000001',
            subject_id: 'u_1',
            subject_type: 'user',
            rank: 1,
            distance_m: 5000,
            finish_s: 1200,
            tied: false,
          },
        ],
      },
    });
    expect(valid).toEqual({ valid: true });

    const invalid = validator.validate('race.finished', {
      event_id: 'ev_1',
      type: 'race.finished',
      version: 1,
      occurred_at: '2026-12-11T00:00:00.000Z',
      producer: 'other-service',
      trace_id: '',
      payload: { room_id: 'rm_1', mode: 'distance', results: [] },
    });
    expect(invalid.valid).toBe(false);
  });

  it('validates subject.deleted v1 event payload against schema', () => {
    expect(
      validator.validate('subject.deleted', {
        event_id: 'ev_01JTEST000000000000000002',
        type: 'subject.deleted',
        version: 1,
        occurred_at: '2026-12-11T00:00:00.000Z',
        producer: 'identity-service',
        trace_id: '',
        payload: {
          subject_id: 'u_deleted_1',
          subject_type: 'user',
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('subject.deleted', {
        event_id: 'ev_2',
        type: 'subject.deleted',
        version: 1,
        occurred_at: 'not-a-date',
        producer: 'identity-service',
        trace_id: '',
        payload: { subject_id: '', subject_type: 'admin' },
      }).valid,
    ).toBe(false);
  });
});
