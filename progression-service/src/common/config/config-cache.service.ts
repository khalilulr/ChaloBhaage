import * as fs from 'fs';
import * as path from 'path';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Ajv from 'ajv';
import { PrismaService } from '../../prisma/prisma.service';
import { AppException } from '../errors/app.exception';
import { MetricsService } from '../metrics/metrics.service';
import { AppConfig } from './app.config';
import { LevelConfig, ProgressionConfig, ReferencePaceBand } from './progression-config.types';

export interface ConfigVersionMetadata {
  version: number;
  effective_at: string;
  announced_at: string | null;
}

interface RawConfigServiceLevel {
  number?: unknown;
  level?: unknown;
  target?: { distance_m?: unknown; max_time_s?: unknown };
  coin_reward?: unknown;
  skip_cost?: unknown;
  skippable?: unknown;
  premium_only?: unknown;
}

interface RawConfigServiceBand {
  up_to_m?: unknown;
  max_distance_m?: unknown;
  pace_s_per_km?: unknown;
  reference_pace?: unknown;
}

interface RawConfigServiceTier {
  key?: unknown;
  name?: unknown;
  min_rating?: unknown;
  min_levels_cleared?: unknown;
}

interface RawConfigServiceSnapshot {
  levels?: unknown;
  settings?: Record<string, unknown>;
  rank_tiers?: unknown;
  tiers?: unknown;
  badges?: unknown;
  area_scopes?: unknown;
}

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

function mapReferencePaceBands(
  rawBands: unknown,
): { mapped: ReferencePaceBand[]; fallbackPace: number } | null {
  if (!Array.isArray(rawBands) || rawBands.length === 0) {
    return null;
  }
  const mapped: ReferencePaceBand[] = rawBands.map((entry) => {
    const b = (entry ?? {}) as RawConfigServiceBand;
    const maxDist = b.max_distance_m !== undefined ? b.max_distance_m : b.up_to_m;
    const refPace = b.reference_pace !== undefined ? b.reference_pace : b.pace_s_per_km;
    return {
      max_distance_m: maxDist === null ? null : Number(maxDist),
      reference_pace: Number(refPace),
    };
  });
  return {
    mapped,
    fallbackPace: mapped[0].reference_pace,
  };
}

export function normalizeSnapshotResponse(rawBody: unknown): {
  config: ProgressionConfig;
  effectiveAt: Date | null;
} {
  const unwrapped = unwrapConfigPayload(rawBody);
  if (unwrapped === null || typeof unwrapped !== 'object') {
    throw new Error('Invalid progression config: response payload is not an object.');
  }

  const envelope = unwrapped as Record<string, unknown>;
  if (
    'snapshot' in envelope &&
    envelope.snapshot !== null &&
    typeof envelope.snapshot === 'object'
  ) {
    const version = envelope.version;
    const effectiveAt =
      typeof envelope.effective_at === 'string' && !Number.isNaN(Date.parse(envelope.effective_at))
        ? new Date(envelope.effective_at)
        : null;
    const snap = envelope.snapshot as RawConfigServiceSnapshot;
    const settings = (snap.settings ?? {}) as Record<string, unknown>;

    if (!snap.settings || typeof snap.settings !== 'object') {
      throw new Error('Invalid progression config: snapshot.settings must be an object.');
    }

    const rawLevels = Array.isArray(snap.levels) ? snap.levels : null;
    if (!rawLevels) {
      throw new Error('Invalid progression config: snapshot.levels must be an array.');
    }
    const levels = rawLevels.map((item) => {
      const l = (item ?? {}) as RawConfigServiceLevel;
      return {
        level: l.level !== undefined ? l.level : l.number,
        target: l.target,
        coin_reward: l.coin_reward,
        skip_cost: l.skip_cost === null || l.skip_cost === undefined ? 0 : l.skip_cost,
        premium_only: l.premium_only,
        skippable: l.skippable,
      };
    });

    const rawTiers = Array.isArray(snap.rank_tiers)
      ? snap.rank_tiers
      : Array.isArray(snap.tiers)
        ? snap.tiers
        : null;
    if (!rawTiers) {
      throw new Error('Invalid progression config: snapshot.rank_tiers must be an array.');
    }
    const tiers = rawTiers.map((item) => {
      const t = (item ?? {}) as RawConfigServiceTier;
      return {
        name: t.name !== undefined ? t.name : t.key,
        min_rating: t.min_rating,
        min_levels_cleared: t.min_levels_cleared,
      };
    });

    const rawRating = (settings.rating ?? {}) as Record<string, unknown>;
    if (!settings.rating || typeof settings.rating !== 'object') {
      throw new Error('Invalid progression config: snapshot.settings.rating must be an object.');
    }

    let ratingObj: Record<string, unknown>;
    const flatBands = mapReferencePaceBands(rawRating.reference_pace_bands);
    if (flatBands) {
      ratingObj = {
        ...rawRating,
        reference_pace:
          rawRating.reference_pace !== undefined
            ? rawRating.reference_pace
            : flatBands.fallbackPace,
        reference_pace_bands: {
          run: flatBands.mapped,
          walk: flatBands.mapped,
        },
      };
    } else {
      ratingObj = { ...rawRating };
    }

    const mapped = {
      version,
      coin_skip_ceiling: settings.coin_skip_ceiling,
      max_levels_per_skip: settings.max_levels_per_skip,
      ...(settings.premium_only_last_levels !== undefined
        ? { premium_only_last_levels: settings.premium_only_last_levels }
        : {}),
      ...(settings.streak_freeze_window_days !== undefined
        ? { streak_freeze_window_days: settings.streak_freeze_window_days }
        : {}),
      walk_tier_cap: settings.walk_tier_cap,
      levels,
      rating: ratingObj,
      tiers,
      badges: snap.badges,
      ...(snap.area_scopes !== undefined ? { area_scopes: snap.area_scopes } : {}),
    };

    return {
      config: validateProgressionConfig(mapped),
      effectiveAt,
    };
  }

  return {
    config: validateProgressionConfig(unwrapped),
    effectiveAt: null,
  };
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

  async fetchRemoteVersion(): Promise<ConfigVersionMetadata | null> {
    const url = `${this.appConfig.configServiceUrl}/internal/config/version`;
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
        return null;
      }
      const rawJson = (await response.json()) as unknown;
      const unwrapped = unwrapConfigPayload(rawJson);
      if (!unwrapped || typeof unwrapped !== 'object') {
        return null;
      }
      const meta = unwrapped as Record<string, unknown>;
      if (typeof meta.version !== 'number' || typeof meta.effective_at !== 'string') {
        return null;
      }
      return {
        version: meta.version,
        effective_at: meta.effective_at,
        announced_at: typeof meta.announced_at === 'string' ? meta.announced_at : null,
      };
    } catch {
      return null;
    }
  }

  async syncIfRemoteVersionNewer(): Promise<boolean> {
    const meta = await this.fetchRemoteVersion();
    if (!meta) {
      return false;
    }
    if (
      this.syncedFromRemote &&
      this.lastGoodSnapshot &&
      meta.version <= this.lastGoodSnapshot.version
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
      const { config: candidate, effectiveAt } = normalizeSnapshotResponse(rawJson);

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
      await this.persistToDb(candidate, effectiveAt);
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

  private async persistToDb(
    snapshot: ProgressionConfig,
    effectiveAt: Date | null = null,
  ): Promise<void> {
    if (!this.prisma || process.env['SKIP_DB_CONNECT'] === 'true') {
      return;
    }
    try {
      await this.prisma.configSnapshot.upsert({
        where: { version: snapshot.version },
        create: {
          version: snapshot.version,
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          effective_at: effectiveAt,
        },
        update: {
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          effective_at: effectiveAt,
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
    const { config: validated } = normalizeSnapshotResponse(raw);
    this.setActiveSnapshot(validated);
    this.logger.warn(
      { version: validated.version, path: fallbackPath },
      'Loaded fallback progression config snapshot from file',
    );
    return true;
  }
}
