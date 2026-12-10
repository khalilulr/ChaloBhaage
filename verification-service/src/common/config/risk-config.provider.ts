import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import Ajv from 'ajv';
import { AppConfig } from './app.config';
import { RiskConfig } from './risk-config.types';

export const RISK_CONFIG_PROVIDER = Symbol('RISK_CONFIG_PROVIDER');

export interface RiskConfigProvider {
  getConfig(): RiskConfig;
}

/**
 * Loads and JSON-Schema validates risk-config.json at startup (fails fast if invalid).
 * TODO: replace FileRiskConfigProvider with config-service implementation when available.
 */
@Injectable()
export class FileRiskConfigProvider implements RiskConfigProvider {
  private readonly riskConfig: RiskConfig;

  constructor(private readonly appConfig: AppConfig) {
    const resolvedConfigPath = resolvePath(this.appConfig.riskConfigPath);
    const resolvedSchemaPath = resolveRiskSchemaPath();

    if (!fs.existsSync(resolvedConfigPath)) {
      throw new Error(`Risk config file not found at: ${resolvedConfigPath}`);
    }
    if (!fs.existsSync(resolvedSchemaPath)) {
      throw new Error(`Risk config JSON Schema not found at: ${resolvedSchemaPath}`);
    }

    const rawConfig = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf-8')) as unknown;
    const schema = JSON.parse(fs.readFileSync(resolvedSchemaPath, 'utf-8')) as Record<
      string,
      unknown
    >;

    this.riskConfig = validateRiskConfig(rawConfig, schema);
  }

  getConfig(): RiskConfig {
    return this.riskConfig;
  }
}

export function validateRiskConfig(
  rawConfig: unknown,
  schema?: Record<string, unknown>,
): RiskConfig {
  const effectiveSchema =
    schema ??
    (JSON.parse(fs.readFileSync(resolveRiskSchemaPath(), 'utf-8')) as Record<string, unknown>);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile<RiskConfig>(effectiveSchema);
  if (!validate(rawConfig)) {
    const details = (validate.errors ?? [])
      .map((err) => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`.trim())
      .join('; ');
    throw new Error(`Invalid risk config: ${details}`);
  }

  if (rawConfig.levels.medium_from >= rawConfig.levels.high_from) {
    throw new Error(
      `Invalid risk config: levels.medium_from (${rawConfig.levels.medium_from}) must be < levels.high_from (${rawConfig.levels.high_from})`,
    );
  }
  if (rawConfig.stride_min_m >= rawConfig.stride_max_m) {
    throw new Error(
      `Invalid risk config: stride_min_m (${rawConfig.stride_min_m}) must be < stride_max_m (${rawConfig.stride_max_m})`,
    );
  }
  for (let i = 0; i < rawConfig.pace_bands_s_per_km.length; i++) {
    const band = rawConfig.pace_bands_s_per_km[i];
    if (band.impossible >= band.elite) {
      throw new Error(
        `Invalid risk config: pace_bands_s_per_km[${i}].impossible (${band.impossible}) must be < elite (${band.elite})`,
      );
    }
    if (i > 0 && band.up_to_m <= rawConfig.pace_bands_s_per_km[i - 1].up_to_m) {
      throw new Error(
        `Invalid risk config: pace_bands_s_per_km[${i}].up_to_m must be strictly increasing`,
      );
    }
  }
  for (let i = 0; i < rawConfig.detector_params.cadence_bands_spm.length; i++) {
    const band = rawConfig.detector_params.cadence_bands_spm[i];
    if (band.min_spm >= band.max_spm) {
      throw new Error(
        `Invalid risk config: detector_params.cadence_bands_spm[${i}].min_spm (${band.min_spm}) must be < max_spm (${band.max_spm})`,
      );
    }
  }

  return rawConfig;
}

function resolvePath(target: string): string {
  if (path.isAbsolute(target)) {
    return target;
  }
  return path.resolve(process.cwd(), target);
}

function resolveRiskSchemaPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'config/risk-config.schema.json'),
    path.resolve(__dirname, '../../../config/risk-config.schema.json'),
    path.resolve(__dirname, '../../../../config/risk-config.schema.json'),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  return found ?? candidates[0];
}
