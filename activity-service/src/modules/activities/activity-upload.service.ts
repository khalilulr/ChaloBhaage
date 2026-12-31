import * as crypto from 'crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { AppException, ValidationErrorDetail } from '../../common/errors/app.exception';
import { APP_LOGGER, AppLogger } from '../../common/logger/logger.factory';
import {
  ActivityValidationError,
  validateActivity,
} from '../../domain/validation/activity-validator';
import {
  TrackValidationError,
  filterTrackPointsToWindow,
} from '../../domain/validation/track-validator';
import {
  ACTIVITY_REPOSITORY,
  ActivityRepository,
} from '../../repositories/activity.repository.interface';
import { StorageUnavailableError } from '../tracks/track-storage.interface';
import { ActivityConfigService, DEFAULT_ACTIVITY_TRACKING_CONFIG } from './activity-config.service';
import { ActivityPersistenceService } from './activity-persistence.service';
import { COIN_ESTIMATOR, CoinEstimator } from './coin-estimator';
import { SubmitActivityResponseDto } from './dto/submit-activity.dto';
import { RoomWindowClient } from './room-window.client';
import { UploadBodyMeta } from './upload-body.interceptor';

export interface SubmitUploadResult {
  httpStatus: HttpStatus.ACCEPTED | HttpStatus.OK;
  data: SubmitActivityResponseDto;
}

export interface SubmitUploadParams {
  rawBody: Record<string, unknown>;
  idempotencyKeyHeader: string | string[] | undefined;
  subject: CurrentSubject;
  meta: UploadBodyMeta;
  traceIdHeader: string | string[] | undefined;
}

@Injectable()
export class ActivityUploadService {
  constructor(
    private readonly config: AppConfig,
    @Inject(ACTIVITY_REPOSITORY) private readonly activityRepo: ActivityRepository,
    private readonly persistenceService: ActivityPersistenceService,
    @Inject(COIN_ESTIMATOR) private readonly coinEstimator: CoinEstimator,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
    @Optional() private readonly activityConfigService?: ActivityConfigService,
    @Optional() private readonly roomWindowClient?: RoomWindowClient,
  ) {}

  async submit(params: SubmitUploadParams): Promise<SubmitUploadResult> {
    const startMs = Date.now();
    const traceId = resolveTraceId(params.traceIdHeader);
    const raw = params.rawBody;

    let activityId: string | null = null;
    let outcomeResult = 'error';
    const activityTypeLog =
      typeof raw.activity_type === 'string'
        ? raw.activity_type
        : typeof raw.type === 'string'
          ? raw.type
          : 'unknown';
    const pointCountLog = Array.isArray(raw.track) ? raw.track.length : 0;

    try {
      const idempotencyKey = normalizeHeaderString(params.idempotencyKeyHeader);
      if (!idempotencyKey) {
        outcomeResult = 'validation_failed';
        throw AppException.validationFailed('Idempotency-Key header is required.', [
          {
            field: 'Idempotency-Key',
            rule: 'IDEMPOTENCY_KEY_REQUIRED',
            message: 'Idempotency-Key header is required.',
          },
        ]);
      }

      if (typeof raw.client_run_id === 'string' && idempotencyKey !== raw.client_run_id) {
        outcomeResult = 'validation_failed';
        throw AppException.validationFailed('Idempotency-Key header must match client_run_id.', [
          {
            field: 'Idempotency-Key',
            rule: 'IDEMPOTENCY_KEY_MISMATCH',
            message: 'Idempotency-Key header must match client_run_id.',
          },
        ]);
      }

      const trackingConfig = this.activityConfigService
        ? await this.activityConfigService.getConfig()
        : DEFAULT_ACTIVITY_TRACKING_CONFIG;

      // Explicitly strip unknown fields and reject non-string timestamps/metadata
      const startedAtStr = requireIsoString(raw.started_at, 'started_at');
      const endedAtStr = requireIsoString(raw.ended_at, 'ended_at');
      const roomId = optionalStringOrNull(raw.room_id, 'room_id');
      const deviceModel = optionalStringOrNull(raw.device_model, 'device_model');
      const appVersion = optionalStringOrNull(raw.app_version, 'app_version');
      const mockLocation = optionalBooleanDefaultFalse(raw.mock_location, 'mock_location');

      const resolvedActivityType =
        typeof raw.activity_type === 'string'
          ? raw.activity_type
          : typeof raw.type === 'string'
            ? raw.type
            : '';

      if (raw.source !== undefined && raw.source !== null && typeof raw.source !== 'string') {
        throw validationDetail('source', 'INVALID_SOURCE', 'source must be a string.');
      }
      if (
        raw.distance_source !== undefined &&
        raw.distance_source !== null &&
        typeof raw.distance_source !== 'string'
      ) {
        throw validationDetail(
          'distance_source',
          'INVALID_SOURCE',
          'distance_source must be a string.',
        );
      }
      const resolvedSource =
        typeof raw.source === 'string' && raw.source.trim().length > 0
          ? raw.source.trim()
          : typeof raw.distance_source === 'string' && raw.distance_source.trim().length > 0
            ? raw.distance_source.trim()
            : null;

      const validated = this.runDomainValidation({
        activity_type: resolvedActivityType,
        client_run_id: typeof raw.client_run_id === 'string' ? raw.client_run_id : '',
        started_at: startedAtStr,
        ended_at: endedAtStr,
        duration_s: raw.duration_s as number | null | undefined,
        reported_distance_m: raw.reported_distance_m as number | null | undefined,
        distance_m: raw.distance_m as number | null | undefined,
        steps: raw.steps as number | null | undefined,
        source: resolvedSource,
        room_id: roomId,
        track: raw.track,
      });

      // Check existing submission before enforcing pending/daily caps so idempotent retries succeed
      const existing = await this.activityRepo.findByClientRunId(validated.client_run_id);
      if (!existing) {
        if (validated.activity_type === 'treadmill') {
          const tmCfg = trackingConfig.treadmill;
          const distM =
            typeof raw.distance_m === 'number'
              ? raw.distance_m
              : typeof raw.reported_distance_m === 'number'
                ? raw.reported_distance_m
                : 0;
          const maxDistM = tmCfg.max_distance_km * 1000;
          if (distM > maxDistM) {
            outcomeResult = 'distance_too_long';
            throw AppException.distanceTooLong(
              `Treadmill distance exceeds maximum of ${tmCfg.max_distance_km} km.`,
              { distance_m: distM, max_distance_m: maxDistM },
            );
          }
          if (validated.duration_s > tmCfg.max_duration_s) {
            outcomeResult = 'duration_too_long';
            throw AppException.durationTooLong(
              `Treadmill duration exceeds maximum of ${tmCfg.max_duration_s} seconds.`,
              { duration_s: validated.duration_s, max_duration_s: tmCfg.max_duration_s },
            );
          }
          if (distM > 0 && validated.duration_s > 0) {
            const paceSPerKm = validated.duration_s / (distM / 1000);
            if (paceSPerKm < tmCfg.min_pace_s_per_km || paceSPerKm > tmCfg.max_pace_s_per_km) {
              outcomeResult = 'pace_out_of_range';
              throw AppException.paceOutOfRange(
                `Treadmill pace must be between ${tmCfg.min_pace_s_per_km} and ${tmCfg.max_pace_s_per_km} s/km.`,
                {
                  pace_s_per_km: Math.round(paceSPerKm * 10) / 10,
                  min_pace_s_per_km: tmCfg.min_pace_s_per_km,
                  max_pace_s_per_km: tmCfg.max_pace_s_per_km,
                },
              );
            }
          }
          if (this.activityRepo.sumTreadmillCoinsForDay && tmCfg.daily_coin_cap > 0) {
            const dayStart = new Date(
              Date.UTC(
                validated.started_at.getUTCFullYear(),
                validated.started_at.getUTCMonth(),
                validated.started_at.getUTCDate(),
              ),
            );
            const dayEnd = new Date(dayStart.getTime() + 86_400_000);
            const usedToday = await this.activityRepo.sumTreadmillCoinsForDay(
              params.subject.sub,
              dayStart,
              dayEnd,
            );
            if (usedToday >= tmCfg.daily_coin_cap) {
              outcomeResult = 'daily_cap_reached';
              throw AppException.dailyCapReached(
                `Daily treadmill coin cap (${tmCfg.daily_coin_cap}) reached.`,
                { used_today: usedToday, daily_coin_cap: tmCfg.daily_coin_cap },
              );
            }
          }
        }

        const pendingCount = await this.activityRepo.countPendingByOwner(params.subject.sub);
        if (pendingCount >= this.config.maxPendingPerOwner) {
          outcomeResult = 'rate_limited';
          throw AppException.rateLimited(
            `Maximum pending activities cap (${this.config.maxPendingPerOwner}) reached.`,
          );
        }

        if (
          roomId &&
          validated.track &&
          validated.activity_type !== 'treadmill' &&
          this.roomWindowClient
        ) {
          const raceWindow = await this.roomWindowClient.fetchRaceWindow(roomId);
          if (raceWindow?.go_at) {
            try {
              const filtered = filterTrackPointsToWindow({
                points: validated.track,
                startedAt: validated.started_at,
                endedAt: validated.ended_at,
                durationS: validated.duration_s,
                windowStart: raceWindow.go_at,
                windowEnd: raceWindow.end_at,
              });
              validated.track = filtered.points;
              validated.started_at = filtered.startedAt;
              validated.ended_at = filtered.endedAt;
              validated.duration_s = filtered.durationS;
            } catch (err) {
              if (err instanceof ActivityValidationError || err instanceof TrackValidationError) {
                outcomeResult = 'validation_failed';
                throw this.mapDomainError(err);
              }
              throw err;
            }
          }
        }
      }

      let saved;
      try {
        saved = await this.persistenceService.saveNewActivity({
          owner_id: params.subject.sub,
          owner_type: params.subject.sub_type,
          client_run_id: validated.client_run_id,
          activity_type: validated.activity_type,
          started_at: validated.started_at,
          ended_at: validated.ended_at,
          duration_s: validated.duration_s,
          reported_distance_m:
            typeof raw.reported_distance_m === 'number' ? raw.reported_distance_m : null,
          distance_m: typeof raw.distance_m === 'number' ? raw.distance_m : null,
          steps: typeof raw.steps === 'number' ? raw.steps : null,
          source: resolvedSource,
          room_id: roomId,
          device_model: deviceModel,
          app_version: appVersion,
          mock_location: mockLocation,
          track: validated.track,
          trace_id: traceId,
        });
      } catch (err) {
        if (err instanceof StorageUnavailableError) {
          outcomeResult = 'storage_unavailable';
          throw AppException.storageUnavailable();
        }
        if (err instanceof ActivityValidationError || err instanceof TrackValidationError) {
          outcomeResult = 'validation_failed';
          throw this.mapDomainError(err);
        }
        throw err;
      }

      if (saved.status === 'conflict') {
        outcomeResult = 'idempotency_conflict';
        throw AppException.idempotencyConflict();
      }
      if (saved.status === 'id-taken') {
        outcomeResult = 'client_run_id_taken';
        throw AppException.clientRunIdTaken();
      }

      activityId = saved.activity.id;
      outcomeResult = saved.status;

      const estimatedCoins =
        saved.status === 'replayed'
          ? this.coinEstimator.estimate({
              activity_type: saved.activity.activity_type,
              distance_m: saved.activity.distance_m,
            })
          : saved.activity.estimated_coins;

      const modeCfg =
        saved.activity.activity_type === 'treadmill'
          ? trackingConfig.treadmill
          : saved.activity.activity_type === 'walk'
            ? trackingConfig.walk
            : trackingConfig.run;

      return {
        httpStatus: saved.status === 'replayed' ? HttpStatus.OK : HttpStatus.ACCEPTED,
        data: {
          activity_id: saved.activity.id,
          status: saved.status === 'created' ? 'pending' : saved.activity.status,
          estimated_coins: estimatedCoins,
          counts_for_streak: modeCfg.counts_for_streak,
          counts_for_levels: modeCfg.counts_for_levels,
          counts_for_rank: modeCfg.counts_for_rank,
        },
      };
    } catch (err) {
      if (outcomeResult === 'error' && err instanceof AppException) {
        outcomeResult = err.code.toLowerCase();
      }
      throw err;
    } finally {
      this.logger.info(
        {
          activity_id: activityId,
          owner_id: params.subject.sub,
          activity_type: activityTypeLog,
          compressed_bytes: params.meta.compressedBytes,
          uncompressed_bytes: params.meta.uncompressedBytes,
          point_count: pointCountLog,
          result: outcomeResult,
          duration_ms: Date.now() - startMs,
          trace_id: traceId,
        },
        'activity upload processed',
      );
    }
  }

  private runDomainValidation(input: Parameters<typeof validateActivity>[0]) {
    try {
      return validateActivity(input, {
        maxActivityAgeDays: this.config.maxActivityAgeDays,
        futureSkewS: this.config.futureSkewS,
        maxDistanceM: this.config.maxDistanceM,
        maxDurationS: this.config.maxDurationS,
        trackOpts: {
          maxPoints: this.config.maxTrackPoints,
          maxUncompressedBytes: this.config.maxUncompressedBytes,
        },
      });
    } catch (err) {
      if (err instanceof ActivityValidationError || err instanceof TrackValidationError) {
        throw this.mapDomainError(err);
      }
      throw err;
    }
  }

  private mapDomainError(err: ActivityValidationError | TrackValidationError): AppException {
    if (err instanceof TrackValidationError && err.code === 'TRACK_TOO_LARGE') {
      return AppException.trackTooLarge(this.config.maxUncompressedBytes);
    }
    const detail: ValidationErrorDetail = {
      field: err.field,
      rule: err.code,
      message: err.message,
    };
    return AppException.validationFailed(err.message, [detail]);
  }
}

function normalizeHeaderString(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function resolveTraceId(value: string | string[] | undefined): string {
  return normalizeHeaderString(value) ?? crypto.randomUUID();
}

function validationDetail(field: string, rule: string, message: string): AppException {
  return AppException.validationFailed(message, [{ field, rule, message }]);
}

function requireIsoString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationDetail(field, 'INVALID_DATE', `${field} must be a valid ISO timestamp.`);
  }
  return value;
}

function optionalStringOrNull(value: unknown, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw validationDetail(field, 'INVALID_TYPE', `${field} must be a string.`);
  }
  return value;
}

function optionalBooleanDefaultFalse(value: unknown, field: string): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== 'boolean') {
    throw validationDetail(field, 'INVALID_TYPE', `${field} must be a boolean.`);
  }
  return value;
}
