import { Global, Inject, Injectable, Logger, Module, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DEFAULT_ROOM_SETTINGS, RoomSettingsConfig, toPublicRoomConfig } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { AppConfig } from './app.config';

const DEFAULT_CONFIG_KEY = 'default';
const CACHE_TTL_MS = 10_000;

@Injectable()
export class RoomConfigService {
  private readonly logger = new Logger(RoomConfigService.name);
  private cachedConfig: RoomSettingsConfig | null = null;
  private cachedVersion = 1;
  private cacheLoadedAtMs = 0;

  constructor(
    @Optional() @Inject(PrismaService) private readonly prisma: PrismaService | null,
    private readonly appConfig: AppConfig,
  ) {}

  invalidateCache(): void {
    this.cachedConfig = null;
    this.cacheLoadedAtMs = 0;
  }

  async getSettings(forceRefresh = false): Promise<RoomSettingsConfig> {
    const nowMs = Date.now();
    if (!forceRefresh && this.cachedConfig && nowMs - this.cacheLoadedAtMs < CACHE_TTL_MS) {
      return this.applyExplicitEnvOverrides(this.cachedConfig);
    }

    if (process.env['SKIP_DB_CONNECT'] === 'true' || !this.prisma?.roomConfigRecord?.findUnique) {
      return this.applyExplicitEnvOverrides(DEFAULT_ROOM_SETTINGS);
    }

    try {
      const row = await this.prisma.roomConfigRecord.findUnique({
        where: { key: DEFAULT_CONFIG_KEY },
      });
      if (row && row.config && typeof row.config === 'object') {
        const merged = this.mergeWithDefaults(row.config as Partial<RoomSettingsConfig>);
        this.cachedConfig = merged;
        this.cachedVersion = row.version;
        this.cacheLoadedAtMs = nowMs;
        return this.applyExplicitEnvOverrides(merged);
      }
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed loading room_configs from DB; falling back to cached or default settings',
      );
      if (this.cachedConfig) {
        return this.applyExplicitEnvOverrides(this.cachedConfig);
      }
    }

    return this.applyExplicitEnvOverrides(DEFAULT_ROOM_SETTINGS);
  }

  async getPublicConfig() {
    const settings = await this.getSettings();
    return toPublicRoomConfig(settings);
  }

  async getAdminConfig() {
    const settings = await this.getSettings(true);
    return {
      version: this.cachedVersion,
      config: settings,
    };
  }

  async updateAdminConfig(
    patch: Partial<RoomSettingsConfig>,
    adminId: string,
  ): Promise<{ version: number; config: RoomSettingsConfig }> {
    const current = await this.getSettings(true);
    const merged = this.mergeWithDefaults({
      ...current,
      ...patch,
      slots: patch.slots ? { ...current.slots, ...patch.slots } : current.slots,
      runner_name: patch.runner_name
        ? { ...current.runner_name, ...patch.runner_name }
        : current.runner_name,
      notice: patch.notice ? { ...current.notice, ...patch.notice } : current.notice,
      race_types: patch.race_types ?? current.race_types,
    });

    if (this.prisma?.roomConfigRecord?.upsert) {
      const saved = await this.prisma.roomConfigRecord.upsert({
        where: { key: DEFAULT_CONFIG_KEY },
        create: {
          key: DEFAULT_CONFIG_KEY,
          config: merged as unknown as Prisma.InputJsonValue,
          version: 1,
          updated_by: adminId,
          updated_at: new Date(),
        },
        update: {
          config: merged as unknown as Prisma.InputJsonValue,
          version: { increment: 1 },
          updated_by: adminId,
          updated_at: new Date(),
        },
      });
      this.cachedVersion = saved.version;
    }

    this.cachedConfig = merged;
    this.cacheLoadedAtMs = Date.now();
    return { version: this.cachedVersion, config: merged };
  }

  private mergeWithDefaults(raw: Partial<RoomSettingsConfig>): RoomSettingsConfig {
    return {
      slots: raw.slots ?? DEFAULT_ROOM_SETTINGS.slots,
      race_types:
        Array.isArray(raw.race_types) && raw.race_types.length > 0
          ? raw.race_types
          : DEFAULT_ROOM_SETTINGS.race_types,
      runner_name: raw.runner_name ?? DEFAULT_ROOM_SETTINGS.runner_name,
      code_length: raw.code_length ?? DEFAULT_ROOM_SETTINGS.code_length,
      notice: raw.notice ?? DEFAULT_ROOM_SETTINGS.notice,
      live_mode_text: raw.live_mode_text ?? DEFAULT_ROOM_SETTINGS.live_mode_text,
      results_only_mode_text:
        raw.results_only_mode_text ?? DEFAULT_ROOM_SETTINGS.results_only_mode_text,
      require_full_to_start:
        typeof raw.require_full_to_start === 'boolean'
          ? raw.require_full_to_start
          : DEFAULT_ROOM_SETTINGS.require_full_to_start,
      countdown_seconds: raw.countdown_seconds ?? DEFAULT_ROOM_SETTINGS.countdown_seconds,
      presence_timeout_s: raw.presence_timeout_s ?? DEFAULT_ROOM_SETTINGS.presence_timeout_s,
      lobby_idle_timeout_s: raw.lobby_idle_timeout_s ?? DEFAULT_ROOM_SETTINGS.lobby_idle_timeout_s,
      finished_retention_days:
        raw.finished_retention_days ?? DEFAULT_ROOM_SETTINGS.finished_retention_days,
      race_timeout_s: raw.race_timeout_s ?? DEFAULT_ROOM_SETTINGS.race_timeout_s,
      disconnect_finish_grace_s:
        raw.disconnect_finish_grace_s ?? DEFAULT_ROOM_SETTINGS.disconnect_finish_grace_s,
      paths_max_points: raw.paths_max_points ?? DEFAULT_ROOM_SETTINGS.paths_max_points,
      paths_rate_limit_per_min:
        raw.paths_rate_limit_per_min ?? DEFAULT_ROOM_SETTINGS.paths_rate_limit_per_min,
    };
  }

  private applyExplicitEnvOverrides(cfg: RoomSettingsConfig): RoomSettingsConfig {
    const noticeVer = this.appConfig.explicitRoomNoticeVersion;
    const noticeLines = this.appConfig.explicitRoomNoticeLines;
    const holdS = this.appConfig.explicitDisconnectHoldS;
    const retentionDays = this.appConfig.explicitRoomRetentionDays;
    const finishGraceS = this.appConfig.explicitDisconnectFinishGraceS;

    return {
      ...cfg,
      notice: {
        ...cfg.notice,
        ...(noticeVer ? { version: noticeVer } : {}),
        ...(noticeLines ? { body: noticeLines.join(' ') } : {}),
      },
      ...(holdS !== null ? { presence_timeout_s: holdS } : {}),
      ...(retentionDays !== null ? { finished_retention_days: retentionDays } : {}),
      ...(finishGraceS !== null ? { disconnect_finish_grace_s: finishGraceS } : {}),
    };
  }
}

@Global()
@Module({
  providers: [RoomConfigService],
  exports: [RoomConfigService],
})
export class RoomConfigModule {}
