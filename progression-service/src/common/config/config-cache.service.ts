import * as fs from 'fs';
import * as path from 'path';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Ajv from 'ajv';
import { PrismaService } from '../../prisma/prisma.service';
import { AppException } from '../errors/app.exception';
import { MetricsService } from '../metrics/metrics.service';
import { AppConfig } from './app.config';
import { LevelConfig, ProgressionConfig } from './progression-config.types';

function resolveSchemaPath(filename: string): string {
  const candidates = [
    path.resolve(process.cwd(), 'config', filename),
    path.resolve(__dirname, '../../../config', filename),
    path.resolve(__dirname, '../../../../config', filename),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Progression config JSON Schema not found: ${filename}`);
  }
  return found;
}

function resolveFilePath(target: string): string {
  return path.isAbsolute(target) ? target : path.resolve(process.cwd(), target);
}

export function validateProgressionConfig(
  rawConfig: unknown,
  schema?: Record<string, unknown>,
): ProgressionConfig {
  const effectiveSchema =
    schema ??
    (JSON.parse(
      fs.readFileSync(resolveSchemaPath('progression-config.schema.json'), 'utf-8'),
    ) as Record<string, unknown>);

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile<ProgressionConfig>(effectiveSchema);
  if (!validate(rawConfig)) {
    const details = (validate.errors ?? [])
      .map((err) => `${err.instancePath || '/'} ${err.message ?? 'invalid'}`.trim())
      .join('; ');
    throw new Error(`Invalid progression config: ${details}`);
  }

  const seenLevels = new Set<number>();
  for (const lvl of rawConfig.levels) {
    if (seenLevels.has(lvl.level)) {
      throw new Error(`Invalid progression config: duplicate level ${lvl.level}`);
    }
    seenLevels.add(lvl.level);
  }

  const tierNames = new Set(rawConfig.tiers.map((t) => t.name));
  if (!tierNames.has(rawConfig.walk_tier_cap)) {
    throw new Error(
      `Invalid progression config: walk_tier_cap "${rawConfig.walk_tier_cap}" not present in tiers`,
    );
  }

  return rawConfig;
}

export function unwrapConfigPayload(rawBody: unknown): unknown {
  if (
    rawBody !== null &&
    typeof rawBody === 'object' &&
    'data' in rawBody &&
    (rawBody as Record<string, unknown>).data !== null &&
    typeof (rawBody as Record<string, unknown>).data === 'object'
  ) {
    return (rawBody as Record<string, unknown>).data;
  }
  return rawBody;
}

@Injectable()
export class ConfigCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConfigCacheService.name);
  private lastGoodSnapshot: ProgressionConfig | null = null;
  private levelIndex = new Map<number, LevelConfig>();
  private refreshInFlight: Promise<ProgressionConfig | null> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;
  private destroyed = false;
  private syncedFromRemote = false;

  constructor(
    private readonly appConfig: AppConfig,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.destroyed = false;
    if (process.env['SKIP_CONFIG_FETCH'] === 'true') {
      this.tryLoadFallback();
      return;
    }

    try {
      await this.refreshFromRemote({ throwOnError: true });
      this.syncedFromRemote = true;
      return;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Initial config-service fetch failed; checking persisted/fallback snapshot and scheduling background retry',
      );
    }

    const loaded = (await this.tryLoadFromDb()) || this.tryLoadFallback();
    if (!loaded) {
      throw new Error('Unable to load initial progression config snapshot from config-service.');
    }

    this.scheduleBackgroundRetry();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  isSyncedFromRemote(): boolean {
    return this.syncedFromRemote;
  }

  getSnapshot(): ProgressionConfig {
    if (!this.lastGoodSnapshot) {
      throw AppException.serviceUnavailable('Progression config snapshot is not loaded.');
    }
    return this.lastGoodSnapshot;
  }

  hasSnapshot(): boolean {
    return this.lastGoodSnapshot !== null;
  }

  getLevel(levelNumber: number): LevelConfig | undefined {
    this.getSnapshot();
    return this.levelIndex.get(levelNumber);
  }

  async handleConfigPublished(publishedVersion?: number): Promise<boolean> {
    if (
      publishedVersion !== undefined &&
      this.syncedFromRemote &&
      this.lastGoodSnapshot &&
      publishedVersion <= this.lastGoodSnapshot.version
    ) {
      return false;
    }
    const updated = await this.refreshFromRemote({ throwOnError: false });
    return updated !== null;
  }

  async refreshFromRemote(
    opts: { throwOnError?: boolean } = {},
  ): Promise<ProgressionConfig | null> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const work = this.doRefreshFromRemote(opts.throwOnError ?? false);
    this.refreshInFlight = work;
    try {
      return await work;
    } finally {
      this.refreshInFlight = null;
    }
  }

  private async doRefreshFromRemote(throwOnError: boolean): Promise<ProgressionConfig | null> {
    const pathPart = this.appConfig.configSnapshotPath.startsWith('/')
      ? this.appConfig.configSnapshotPath
      : `/${this.appConfig.configSnapshotPath}`;
    const url = `${this.appConfig.configServiceUrl}${pathPart}`;

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Internal-Token': this.appConfig.configServiceToken,
        },
        signal: AbortSignal.timeout(this.appConfig.configTimeoutMs),
      });

      if (!response.ok) {
        throw new Error(`config-service responded with HTTP ${response.status}`);
      }

      const rawJson = (await response.json()) as unknown;
      const candidate = validateProgressionConfig(unwrapConfigPayload(rawJson));

      if (
        this.syncedFromRemote &&
        this.lastGoodSnapshot &&
        candidate.version < this.lastGoodSnapshot.version
      ) {
        this.logger.warn(
          {
            current_version: this.lastGoodSnapshot.version,
            fetched_version: candidate.version,
          },
          'Ignoring stale config snapshot older than active version',
        );
        return this.lastGoodSnapshot;
      }

      this.setActiveSnapshot(candidate);
      this.syncedFromRemote = true;
      this.retryAttempt = 0;
      await this.persistToDb(candidate);
      return candidate;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (throwOnError) {
        throw err;
      }
      this.logger.warn(
        { err: msg, active_version: this.lastGoodSnapshot?.version ?? null },
        'Failed to refresh config snapshot from config-service; keeping last good snapshot',
      );
      return null;
    }
  }

  private scheduleBackgroundRetry(): void {
    if (this.destroyed || this.syncedFromRemote || this.retryTimer) {
      return;
    }
    this.retryAttempt += 1;
    const baseMs = this.appConfig.configRetryIntervalMs;
    const delayMs = Math.min(60_000, baseMs * Math.pow(2, Math.min(this.retryAttempt - 1, 4)));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.destroyed || this.syncedFromRemote) {
        return;
      }
      void this.refreshFromRemote({ throwOnError: false }).then((res) => {
        if (!res && !this.destroyed && !this.syncedFromRemote) {
          this.scheduleBackgroundRetry();
        }
      });
    }, delayMs);
    this.retryTimer.unref?.();
  }

  setActiveSnapshot(snapshot: ProgressionConfig): void {
    this.lastGoodSnapshot = snapshot;
    const nextIndex = new Map<number, LevelConfig>();
    for (const lvl of snapshot.levels) {
      nextIndex.set(lvl.level, lvl);
    }
    this.levelIndex = nextIndex;
    this.metrics?.configVersionGauge.set(snapshot.version);
  }

  private async persistToDb(snapshot: ProgressionConfig): Promise<void> {
    if (!this.prisma || process.env['SKIP_DB_CONNECT'] === 'true') {
      return;
    }
    try {
      await this.prisma.configSnapshot.upsert({
        where: { version: snapshot.version },
        create: {
          version: snapshot.version,
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
        },
        update: {
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          fetched_at: new Date(),
        },
      });
    } catch (err) {
      this.logger.warn(
        { version: snapshot.version, err: err instanceof Error ? err.message : String(err) },
        'Failed to persist config snapshot to database',
      );
    }
  }

  private async tryLoadFromDb(): Promise<boolean> {
    if (!this.prisma || process.env['SKIP_DB_CONNECT'] === 'true') {
      return false;
    }
    try {
      const latest = await this.prisma.configSnapshot.findFirst({
        orderBy: { version: 'desc' },
      });
      if (!latest) {
        return false;
      }
      const validated = validateProgressionConfig(latest.snapshot);
      this.setActiveSnapshot(validated);
      this.logger.warn(
        { version: validated.version },
        'Loaded last good config snapshot from database cache',
      );
      return true;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed loading config snapshot from database cache',
      );
      return false;
    }
  }

  private tryLoadFallback(): boolean {
    const fallbackPath = this.appConfig.configFallbackPath;
    if (!fallbackPath) {
      return false;
    }
    const resolved = resolveFilePath(fallbackPath);
    if (!fs.existsSync(resolved)) {
      return false;
    }
    const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as unknown;
    const validated = validateProgressionConfig(raw);
    this.setActiveSnapshot(validated);
    this.logger.warn(
      { version: validated.version, path: fallbackPath },
      'Loaded fallback progression config snapshot from file',
    );
    return true;
  }
}
