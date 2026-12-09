import * as fs from 'fs';
import * as path from 'path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { buildConfigPublishedEnvelope } from '../../modules/config/config-event.factory';
import { ContractValidatorService } from '../../modules/events/contract-validator.service';

describe('Config Event Contract JSON Schemas', () => {
  it('config.published.v1.json is identical to root contract and validates generated envelopes', () => {
    const localPath = path.resolve(__dirname, '../../../contracts/config.published.v1.json');
    const rootPath = path.resolve(__dirname, '../../../../contracts/config.published.v1.json');

    expect(fs.existsSync(localPath)).toBe(true);
    expect(fs.readFileSync(localPath, 'utf-8')).toBe(fs.readFileSync(rootPath, 'utf-8'));

    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const schema = JSON.parse(fs.readFileSync(localPath, 'utf-8')) as Record<string, unknown>;
    const validate = ajv.compile(schema);

    const { envelope } = buildConfigPublishedEnvelope(
      2,
      new Date('2026-12-09T10:00:00.000Z'),
      new Date('2026-12-09T10:00:00.000Z'),
      'tr_test_1',
    );
    expect(validate(envelope)).toBe(true);

    const validatorSvc = new ContractValidatorService();
    expect(validatorSvc.validate('config.published', envelope)).toEqual({ valid: true });
    expect(validatorSvc.validate('unknown.event', envelope).valid).toBe(false);
  });
});
