import * as fs from 'fs';
import * as path from 'path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

describe('Identity Event Contracts (JSON Schema validation)', () => {
  const contractsDir = path.resolve(__dirname, '../../contracts');
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);

  function loadValidator(schemaFile: string) {
    const raw = fs.readFileSync(path.join(contractsDir, schemaFile), 'utf-8');
    return ajv.compile(JSON.parse(raw) as Record<string, unknown>);
  }

  it('validates outgoing event payloads (account.created, account.merged, subject.deleted, subject.export.requested)', () => {
    const now = new Date().toISOString();

    const createdOk = loadValidator('account.created.v1.json')({
      event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
      type: 'account.created',
      version: 1,
      occurred_at: now,
      producer: 'identity-service',
      trace_id: 'tr_1',
      payload: { user_id: 'u_01JDP9X8T3M4K7V6Q2W5N1Z8YR', provider: 'email' },
    });
    expect(createdOk).toBe(true);

    const mergedOk = loadValidator('account.merged.v1.json')({
      event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
      type: 'account.merged',
      version: 1,
      occurred_at: now,
      producer: 'identity-service',
      trace_id: '',
      payload: {
        merge_id: 'mr_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
        guest_id: 'g_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
        user_id: 'u_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
      },
    });
    expect(mergedOk).toBe(true);

    const deletedOk = loadValidator('subject.deleted.v1.json')({
      event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
      type: 'subject.deleted',
      version: 1,
      occurred_at: now,
      producer: 'identity-service',
      trace_id: '',
      payload: { subject_id: 'g_01JDP9X8T3M4K7V6Q2W5N1Z8YR', subject_type: 'guest' },
    });
    expect(deletedOk).toBe(true);

    const exportOk = loadValidator('subject.export.requested.v1.json')({
      event_id: 'ev_01JDP9X8T3M4K7V6Q2W5N1Z8YR',
      type: 'subject.export.requested',
      version: 1,
      occurred_at: now,
      producer: 'identity-service',
      trace_id: 'tr_2',
      payload: { user_id: 'u_01JDP9X8T3M4K7V6Q2W5N1Z8YR', export_id: 'ex_01JDP9' },
    });
    expect(exportOk).toBe(true);
  });

  it('validates consumed event payloads (premium.changed, account.merge.acked) and rejects malformed payloads', () => {
    const now = new Date().toISOString();
    const premValidator = loadValidator('premium.changed.v1.json');
    expect(
      premValidator({
        event_id: 'ev_prem_1',
        type: 'premium.changed',
        version: 1,
        occurred_at: now,
        producer: 'subscription-service',
        payload: { user_id: 'u_1', premium: true },
      }),
    ).toBe(true);
    expect(
      premValidator({
        event_id: 'ev_prem_2',
        type: 'premium.changed',
        version: 1,
        occurred_at: now,
        producer: 'subscription-service',
        payload: { user_id: 'u_1', premium: 'yes' },
      }),
    ).toBe(false);

    const ackValidator = loadValidator('account.merge.acked.v1.json');
    expect(
      ackValidator({
        event_id: 'ev_mr_1_activity_ack',
        type: 'account.merge.acked',
        version: 1,
        occurred_at: now,
        producer: 'activity-service',
        payload: { merge_id: 'mr_1', service: 'activity' },
      }),
    ).toBe(true);
  });
});
