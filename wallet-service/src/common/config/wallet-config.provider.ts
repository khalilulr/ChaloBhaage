import * as fs from 'fs';
import * as path from 'path';
import { Injectable } from '@nestjs/common';
import Ajv from 'ajv';
import { AppConfig } from './app.config';
import { CoinConfig, ShopConfig } from './wallet-config.types';

export const COIN_CONFIG_PROVIDER = Symbol('COIN_CONFIG_PROVIDER');
export const SHOP_CONFIG_PROVIDER = Symbol('SHOP_CONFIG_PROVIDER');

export interface CoinConfigProvider {
  getConfig(): CoinConfig;
}

export interface ShopConfigProvider {
  getConfig(): ShopConfig;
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
    throw new Error(`Wallet config JSON Schema not found: ${filename}`);
  }
  return found;
}

export function validateCoinConfig(
  rawConfig: unknown,
  schema?: Record<string, unknown>,
): CoinConfig {
  const effectiveSchema =
    schema ??
    (JSON.parse(fs.readFileSync(resolveSchemaPath('coin-config.schema.json'), 'utf-8')) as Record<
      string,
      unknown
    >);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile<CoinConfig>(effectiveSchema);
  if (!validate(rawConfig)) {
    const details = (validate.errors ?? [])
      .map((err) => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`.trim())
      .join('; ');
    throw new Error(`Invalid coin config: ${details}`);
  }

  if (rawConfig.speed.min_factor > rawConfig.speed.max_factor) {
    throw new Error(
      `Invalid coin config: speed.min_factor (${rawConfig.speed.min_factor}) must be <= speed.max_factor (${rawConfig.speed.max_factor})`,
    );
  }
  return rawConfig;
}

export function validateShopConfig(
  rawConfig: unknown,
  schema?: Record<string, unknown>,
): ShopConfig {
  const effectiveSchema =
    schema ??
    (JSON.parse(fs.readFileSync(resolveSchemaPath('shop-config.schema.json'), 'utf-8')) as Record<
      string,
      unknown
    >);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile<ShopConfig>(effectiveSchema);
  if (!validate(rawConfig)) {
    const details = (validate.errors ?? [])
      .map((err) => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`.trim())
      .join('; ');
    throw new Error(`Invalid shop config: ${details}`);
  }

  const seen = new Set<string>();
  for (const item of rawConfig.items) {
    if (seen.has(item.id)) {
      throw new Error(`Invalid shop config: duplicate item id "${item.id}"`);
    }
    seen.add(item.id);
  }
  return rawConfig;
}

/**
 * Loads and JSON-Schema validates coin-config.json at startup.
 * TODO: replace FileCoinConfigProvider with config-service client when available.
 */
@Injectable()
export class FileCoinConfigProvider implements CoinConfigProvider {
  private readonly coinConfig: CoinConfig;

  constructor(private readonly appConfig: AppConfig) {
    const configPath = resolveFilePath(this.appConfig.coinConfigPath);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Coin config file not found at: ${configPath}`);
    }
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as unknown;
    this.coinConfig = validateCoinConfig(raw);
  }

  getConfig(): CoinConfig {
    return this.coinConfig;
  }
}

/**
 * Loads and JSON-Schema validates shop-config.json at startup.
 * TODO: replace FileShopConfigProvider with config-service client when available.
 */
@Injectable()
export class FileShopConfigProvider implements ShopConfigProvider {
  private readonly shopConfig: ShopConfig;

  constructor(private readonly appConfig: AppConfig) {
    const configPath = resolveFilePath(this.appConfig.shopConfigPath);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Shop config file not found at: ${configPath}`);
    }
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as unknown;
    this.shopConfig = validateShopConfig(raw);
  }

  getConfig(): ShopConfig {
    return this.shopConfig;
  }
}
