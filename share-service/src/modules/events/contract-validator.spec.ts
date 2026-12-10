import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();

  it('accepts valid subject.deleted v1 events', () => {
    const res = validator.validate('subject.deleted', {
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
    });
    expect(res).toEqual({ valid: true });
  });

  it('rejects malformed subject.deleted payloads', () => {
    const res = validator.validate('subject.deleted', {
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
    });
    expect(res.valid).toBe(false);
  });
});
