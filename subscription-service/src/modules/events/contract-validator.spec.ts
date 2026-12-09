import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('validates valid premium.changed and subject.deleted envelopes', () => {
    expect(
      validator.validate('premium.changed', {
        event_id: 'ev_1',
        type: 'premium.changed',
        version: 1,
        occurred_at: '2026-12-09T12:00:00.000Z',
        producer: 'subscription-service',
        trace_id: 'tr_1',
        payload: {
          user_id: 'u_1',
          premium: true,
          premium_until: '2027-01-08T12:00:00.000Z',
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('premium.changed', {
        event_id: 'ev_2',
        type: 'premium.changed',
        version: 1,
        occurred_at: '2026-12-09T12:00:00.000Z',
        producer: 'subscription-service',
        trace_id: 'tr_2',
        payload: {
          user_id: 'u_1',
          premium: false,
          premium_until: null,
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('subject.deleted', {
        event_id: 'ev_3',
        type: 'subject.deleted',
        version: 1,
        occurred_at: '2026-12-09T12:00:00.000Z',
        producer: 'identity-service',
        trace_id: 'tr_3',
        payload: {
          subject_id: 'u_1',
          subject_type: 'user',
        },
      }),
    ).toEqual({ valid: true });
  });

  it('rejects malformed premium.changed payloads and unknown event types', () => {
    const missingUntil = validator.validate('premium.changed', {
      event_id: 'ev_4',
      type: 'premium.changed',
      version: 1,
      occurred_at: '2026-12-09T12:00:00.000Z',
      producer: 'subscription-service',
      trace_id: 'tr_4',
      payload: {
        user_id: 'u_1',
        premium: true,
      },
    });
    expect(missingUntil.valid).toBe(false);

    const wrongProducer = validator.validate('premium.changed', {
      event_id: 'ev_5',
      type: 'premium.changed',
      version: 1,
      occurred_at: '2026-12-09T12:00:00.000Z',
      producer: 'other-service',
      trace_id: 'tr_5',
      payload: {
        user_id: 'u_1',
        premium: false,
        premium_until: null,
      },
    });
    expect(wrongProducer.valid).toBe(false);

    expect(validator.validate('unknown.event', {}).valid).toBe(false);
  });
});
