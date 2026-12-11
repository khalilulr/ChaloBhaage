import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import Ajv, { ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';

export type ContractValidationResult = { valid: true } | { valid: false; reason: string };

@Injectable()
export class ContractValidatorService {
  private readonly validators = new Map<string, ValidateFunction>();

  constructor() {
    const contractsDir = resolveContractsDir();
    if (!contractsDir) {
      throw new Error('Contracts directory not found.');
    }

    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);

    const files = fs.readdirSync(contractsDir).filter((f) => f.endsWith('.v1.json'));
    for (const file of files) {
      const eventType = file.replace(/\.v1\.json$/, '');
      const schemaPath = path.join(contractsDir, file);
      const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8')) as Record<string, unknown>;
      this.validators.set(eventType, ajv.compile(schema));
    }
  }

  hasSchema(eventType: string): boolean {
    return this.validators.has(eventType);
  }

  registeredEventTypes(): string[] {
    return [...this.validators.keys()];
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

function hasVersionedSchemas(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).some((f) => f.endsWith('.v1.json'));
}

function resolveContractsDir(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../../contracts'),
    path.resolve(__dirname, '../../../contracts'),
    path.resolve(__dirname, '../../../../contracts'),
    path.resolve(process.cwd(), 'contracts'),
    path.resolve(process.cwd(), '../contracts'),
  ];
  return candidates.find(hasVersionedSchemas);
}
