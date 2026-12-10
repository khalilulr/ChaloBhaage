import * as fs from 'fs';
import * as path from 'path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

describe('Wallet Event Contract JSON Schemas', () => {
  const contractsDir = path.resolve(__dirname, '../../../contracts');
  const expectedFiles = [
    'coins.credited.v1.json',
    'coins.debited.v1.json',
    'shop.purchased.v1.json',
    'account.merge.acked.v1.json',
    'activity.verified.v1.json',
    'activity.flagged.v1.json',
    'appeal.resolved.v1.json',
    'level.cleared.v1.json',
    'rank.changed.v1.json',
    'account.merged.v1.json',
    'subject.deleted.v1.json',
  ];

  it('compiles all 11 published and consumed JSON Schemas cleanly', () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);

    for (const file of expectedFiles) {
      const fullPath = path.join(contractsDir, file);
      expect(fs.existsSync(fullPath)).toBe(true);
      const schema = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as Record<string, unknown>;
      const validate = ajv.compile(schema);
      expect(typeof validate).toBe('function');
    }
  });

  it('rejects activity.flagged without required measurements and accepts full valid payloads', () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const schema = JSON.parse(
      fs.readFileSync(path.join(contractsDir, 'activity.flagged.v1.json'), 'utf-8'),
    ) as Record<string, unknown>;
    const validate = ajv.compile(schema);

    expect(
      validate({
        event_id: 'ev_1',
        type: 'activity.flagged',
        version: 1,
        occurred_at: '2026-12-01T06:30:00Z',
        producer: 'verification-service',
        trace_id: 'tr_1',
        payload: {
          activity_id: 'a_1',
          owner_id: 'u_1',
          owner_type: 'user',
          type: 'run',
          risk_level: 'medium',
        },
      }),
    ).toBe(false);

    expect(
      validate({
        event_id: 'ev_2',
        type: 'activity.flagged',
        version: 1,
        occurred_at: '2026-12-01T06:30:00Z',
        producer: 'verification-service',
        trace_id: 'tr_2',
        payload: {
          activity_id: 'a_2',
          owner_id: 'u_1',
          owner_type: 'user',
          type: 'run',
          risk_level: 'high',
          distance_m: 5000,
          duration_s: 1500,
          avg_pace_s_per_km: 300,
          started_at: '2026-12-01T06:00:00Z',
          config_version: 1,
        },
      }),
    ).toBe(true);
  });
});
