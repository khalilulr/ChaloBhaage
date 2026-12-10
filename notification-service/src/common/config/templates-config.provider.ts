import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import Ajv from 'ajv';
import { AppConfig } from './app.config';
import { TemplatesConfig } from './templates-config.types';

export const TEMPLATES_CONFIG_PROVIDER = Symbol('TEMPLATES_CONFIG_PROVIDER');

export interface TemplatesConfigProvider {
  getConfig(): TemplatesConfig;
}

function resolveFilePath(target: string): string {
  return path.isAbsolute(target) ? target : path.resolve(process.cwd(), target);
}

function resolveSchemaPath(filename: string): string {
  const candidates = [
    path.resolve(process.cwd(), 'config', filename),
    path.resolve(__dirname, '../../../config', filename),
    path.resolve(__dirname, '../../../../config', filename),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Templates config JSON Schema not found: ${filename}`);
  }
  return found;
}

export function validateTemplatesConfig(
  rawConfig: unknown,
  schema?: Record<string, unknown>,
): TemplatesConfig {
  const effectiveSchema =
    schema ??
    (JSON.parse(fs.readFileSync(resolveSchemaPath('templates.schema.json'), 'utf-8')) as Record<
      string,
      unknown
    >);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile<TemplatesConfig>(effectiveSchema);
  if (!validate(rawConfig)) {
    const details = (validate.errors ?? [])
      .map((err) => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`.trim())
      .join('; ');
    throw new Error(`Invalid templates config: ${details}`);
  }

  return rawConfig;
}

@Injectable()
export class FileTemplatesConfigProvider implements TemplatesConfigProvider {
  private readonly templatesConfig: TemplatesConfig;

  constructor(private readonly appConfig: AppConfig) {
    const configPath = resolveFilePath(this.appConfig.templatesConfigPath);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Templates config file not found at: ${configPath}`);
    }
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as unknown;
    this.templatesConfig = validateTemplatesConfig(raw);
  }

  getConfig(): TemplatesConfig {
    return this.templatesConfig;
  }
}
