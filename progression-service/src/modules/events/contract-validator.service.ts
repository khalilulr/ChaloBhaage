import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import Ajv, { ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';

export const CONTRACT_EVENTS = [
  'activity.verified',
  'activity.rejected',
  'activity.deleted',
  'appeal.resolved',
  'race.finished',
  'room.results_updated',
  'premium.changed',
  'user.levels_blocked.changed',
  'shop.purchased',
  'config.published',
  'account.merged',
  'subject.deleted',
  'level.cleared',
  'level.skipped',
  'rank.changed',
  'badge.awarded',
  'account.merge.acked',
] as const;

export type ContractEventType = (typeof CONTRACT_EVENTS)[number];

export type ContractValidationResult = { valid: true } | { valid: false; reason: string };

@Injectable()
export class ContractValidatorService {
  private readonly validators = new Map<string, ValidateFunction>();

  constructor() {
    const contractsDir = resolveContractsDir();
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);

    for (const eventType of CONTRACT_EVENTS) {
      const schemaPath = path.join(contractsDir, `${eventType}.v1.json`);
      if (!fs.existsSync(schemaPath)) {
        throw new Error(`Missing contract schema: ${schemaPath}`);
      }
      const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8')) as Record<string, unknown>;
      this.validators.set(eventType, ajv.compile(schema));
    }
  }

  validate(eventType: string, data: unknown): ContractValidationResult {
    const validator = this.validators.get(eventType);
    if (!validator) {
      return { valid: false, reason: `No schema registered for event type ${eventType}` };
    }
    const ok = validator(data);
    if (ok) {
      return { valid: true };
    }
    const reason = (validator.errors ?? [])
      .map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`.trim())
      .join('; ');
    return { valid: false, reason: reason || 'Schema validation failed' };
  }
}

function resolveContractsDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../../contracts'),
    path.resolve(__dirname, '../../../../contracts'),
    path.resolve(process.cwd(), 'contracts'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error('Contracts directory not found.');
  }
  return found;
}
