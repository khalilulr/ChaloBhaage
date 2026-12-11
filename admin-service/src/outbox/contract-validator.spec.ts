import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('loads root event contracts and validates valid envelopes', () => {
    expect(validator.registeredEventTypes().length).toBeGreaterThanOrEqual(1);
    expect(
      validator.validate('premium.changed', {
        event_id: 'ev_1',
        type: 'premium.changed',
        version: 1,
        occurred_at: '2026-12-10T08:00:00Z',
        producer: 'subscription-service',
        trace_id: 'tr_1',
        payload: {
          user_id: 'u_1',
          premium: true,
          premium_until: '2027-01-10T08:00:00Z',
        },
      }),
    ).toEqual({ valid: true });
  });

  it('rejects malformed payloads and unknown event types', () => {
    const invalid = validator.validate('premium.changed', {
      event_id: 'ev_2',
      type: 'premium.changed',
      version: 1,
      occurred_at: '2026-12-10T08:00:00Z',
      producer: 'subscription-service',
      payload: { user_id: 'u_1' },
    });
    expect(invalid.valid).toBe(false);

    const unknown = validator.validate('unknown.event', {});
    expect(unknown.valid).toBe(false);
  });
});
