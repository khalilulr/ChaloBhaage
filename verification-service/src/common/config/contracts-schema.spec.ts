import * as fs from 'fs';
import * as path from 'path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

describe('Contract JSON Schemas', () => {
  const contractsDir = path.resolve(__dirname, '../../../contracts');
  const expectedFiles = [
    'activity.submitted.v1.json',
    'account.merged.v1.json',
    'subject.deleted.v1.json',
    'activity.verified.v1.json',
    'activity.flagged.v1.json',
    'activity.rejected.v1.json',
    'appeal.resolved.v1.json',
    'user.levels_blocked.changed.v1.json',
    'account.merge.acked.v1.json',
  ];

  it('compiles all consumed and published event JSON Schemas with Ajv', () => {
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
});
