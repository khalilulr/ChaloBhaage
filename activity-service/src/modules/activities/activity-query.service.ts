import { Readable } from 'stream';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ActivityStatus, ActivityType } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { CurrentSubject } from '../../common/decorators/current-subject.decorator';
import { AppException } from '../../common/errors/app.exception';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  ACTIVITY_REPOSITORY,
  ActivityRepository,
  ActivityWithDetails,
} from '../../repositories/activity.repository.interface';
import {
  OBJECT_CLEANUP_REPOSITORY,
  ObjectCleanupRepository,
} from '../../repositories/object-cleanup.repository.interface';
import { buildNormalizedRoutePreview } from '../../domain/polyline/route-preview';
import { TRACK_STORAGE, TrackStorage } from '../tracks/track-storage.interface';
import { ActivityConfigService, DEFAULT_ACTIVITY_TRACKING_CONFIG } from './activity-config.service';
import { decodeCursor, encodeCursor } from './cursor';
import {
  ActivityConfigResponseDto,
  ActivityDetailDto,
  ActivityListResponseDto,
  ActivityNeedsReviewDto,
  ActivitySummaryDto,
  InternalActivityDetailDto,
  UpdateActivityDto,
} from './dto/activity-read.dto';

export interface ListActivitiesFilterInput {
  type?: string;
  status?: string;
  from?: string;
  to?: string;
  limit?: string;
  cursor?: string;
}

const VALID_TYPES = new Set<string>(['run', 'walk', 'treadmill']);
const VALID_STATUSES = new Set<string>(['pending', 'verified', 'needs_review', 'rejected', 'left']);

@Injectable()
export class ActivityQueryService {
  private readonly logger = new Logger(ActivityQueryService.name);

  constructor(
    @Inject(ACTIVITY_REPOSITORY) private readonly activityRepo: ActivityRepository,
    @Inject(OBJECT_CLEANUP_REPOSITORY) private readonly cleanupRepo: ObjectCleanupRepository,
    @Inject(TRACK_STORAGE) private readonly trackStorage: TrackStorage,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    @Optional() private readonly activityConfigService?: ActivityConfigService,
  ) {}

  async getConfig(): Promise<ActivityConfigResponseDto> {
    const cfg = this.activityConfigService
      ? await this.activityConfigService.getConfig()
      : DEFAULT_ACTIVITY_TRACKING_CONFIG;
    return {
      walk: cfg.walk as unknown as Record<string, unknown>,
      run: cfg.run as unknown as Record<string, unknown>,
      treadmill: cfg.treadmill as unknown as Record<string, unknown>,
      gps: cfg.gps as unknown as Record<string, unknown>,
      battery: cfg.battery as unknown as Record<string, unknown>,
      countdown_s: cfg.countdown_s,
      unlock_hold_ms: cfg.unlock_hold_ms,
    };
  }

  async updateMetadata(
    id: string,
    subject: CurrentSubject,
    dto: UpdateActivityDto,
  ): Promise<ActivityDetailDto | ActivityNeedsReviewDto> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const existing = await this.activityRepo.findById(id, false);
    if (!existing || existing.owner_id !== subject.sub) {
      throw AppException.notFound('Activity');
    }

    if (existing.status === 'rejected') {
      throw AppException.validationFailed('Rejected activities cannot be edited.', [
        {
          field: 'title',
          rule: 'ACTIVITY_REJECTED',
          message: 'Rejected activities cannot be edited.',
        },
      ]);
    }

    const title = typeof dto.title === 'string' ? dto.title.trim() : '';
    if (title.length < 1 || title.length > 80) {
      throw AppException.validationFailed('title must be between 1 and 80 characters.', [
        {
          field: 'title',
          rule: 'INVALID_TITLE',
          message: 'title must be between 1 and 80 characters.',
        },
      ]);
    }

    let note: string | null = null;
    if (dto.note !== undefined && dto.note !== null) {
      if (typeof dto.note !== 'string') {
        throw AppException.validationFailed('note must be a string.', [
          { field: 'note', rule: 'INVALID_NOTE', message: 'note must be a string.' },
        ]);
      }
      const trimmedNote = dto.note.trim();
      if (trimmedNote.length > 280) {
        throw AppException.validationFailed('note must be at most 280 characters.', [
          {
            field: 'note',
            rule: 'INVALID_NOTE',
            message: 'note must be at most 280 characters.',
          },
        ]);
      }
      note = trimmedNote.length > 0 ? trimmedNote : null;
    }

    if (!this.activityRepo.updateMetadata) {
      throw AppException.internal('Activity metadata update is not configured.');
    }

    const updated = await this.activityRepo.updateMetadata(id, subject.sub, { title, note });
    if (!updated) {
      throw AppException.notFound('Activity');
    }

    if (updated.status === 'needs_review') {
      return this.mapNeedsReviewDetail(updated);
    }
    return this.mapPublicDetail(updated);
  }

  async getById(
    id: string,
    subject: CurrentSubject,
  ): Promise<ActivityDetailDto | ActivityNeedsReviewDto> {
    const activity = await this.activityRepo.findById(id, false);
    if (!activity || activity.owner_id !== subject.sub) {
      throw AppException.notFound('Activity');
    }

    if (activity.status === 'needs_review') {
      return this.mapNeedsReviewDetail(activity);
    }

    return this.mapPublicDetail(activity);
  }

  async listByOwner(
    subject: CurrentSubject,
    rawQuery: ListActivitiesFilterInput,
  ): Promise<ActivityListResponseDto> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const activityType = parseOptionalEnum<ActivityType>(rawQuery.type, VALID_TYPES, 'type');
    const status = parseOptionalEnum<ActivityStatus>(rawQuery.status, VALID_STATUSES, 'status');
    const from = parseOptionalDate(rawQuery.from, 'from');
    const to = parseOptionalDate(rawQuery.to, 'to');
    const limit = parseLimit(rawQuery.limit);
    const cursor = rawQuery.cursor
      ? decodeCursor(rawQuery.cursor, this.config.internalApiToken)
      : undefined;

    const result = await this.activityRepo.listByOwner({
      owner_id: subject.sub,
      limit,
      cursor,
      activity_type: activityType,
      status,
      from,
      to,
    });

    return {
      items: result.items.map((a) => ({
        id: a.id,
        type: a.activity_type,
        started_at: a.started_at.toISOString(),
        distance_m: a.distance_m,
        avg_pace_s_per_km: a.avg_pace_s_per_km,
        status: a.status,
        route_polyline: a.route_polyline,
      })),
      next_cursor: result.next_cursor
        ? encodeCursor(result.next_cursor, this.config.internalApiToken)
        : null,
      has_more: result.has_more,
    };
  }

  async getSummary(
    subject: CurrentSubject,
    rawFrom?: string,
    rawTo?: string,
  ): Promise<ActivitySummaryDto> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const from = parseOptionalDate(rawFrom, 'from');
    const to = parseOptionalDate(rawTo, 'to');

    const summary = await this.activityRepo.getSummaryByOwner(
      subject.sub,
      from || to ? { from, to } : undefined,
    );

    const totalDistanceM =
      summary.by_type.run.distance_m +
      summary.by_type.walk.distance_m +
      summary.by_type.treadmill.distance_m;

    return {
      total_km: Math.round(totalDistanceM) / 1000,
      runs: summary.by_type.run.count,
      walks: summary.by_type.walk.count,
      best_5k_s: summary.best_5km_s,
      // TODO: owned by progression-service
      current_streak_days: null,
    };
  }

  async softDelete(id: string, subject: CurrentSubject): Promise<void> {
    if (subject.sub_type !== 'user') {
      throw AppException.accountRequired();
    }

    const existing = await this.activityRepo.findById(id, true);
    if (!existing || existing.owner_id !== subject.sub) {
      throw AppException.notFound('Activity');
    }

    if (existing.deleted_at !== null) {
      return;
    }

    const trackKey = existing.track_ref;
    let storageDeleteError: string | null = null;

    if (trackKey) {
      try {
        await this.trackStorage.delete(trackKey);
      } catch (err) {
        storageDeleteError = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          { activity_id: id, err: storageDeleteError },
          'Track object delete failed during soft delete; queuing in object_cleanup',
        );
      }
    }

    const deletedAt = new Date();
    const outboxEventId = `ev_${id}_deleted`;
    const deletedEnvelope = {
      event_id: outboxEventId,
      type: 'activity.deleted',
      version: 1,
      occurred_at: deletedAt.toISOString(),
      producer: 'activity-service',
      trace_id: '',
      payload: {
        activity_id: existing.id,
        owner_id: existing.owner_id,
        owner_type: existing.owner_type,
        type: existing.activity_type,
        previous_status: existing.status,
        started_at: existing.started_at.toISOString(),
        deleted_at: deletedAt.toISOString(),
      },
    };

    await this.txHelper.runInTransaction(async (tx) => {
      await this.activityRepo.softDelete(id, subject.sub, tx);
      if (trackKey && storageDeleteError !== null) {
        await this.cleanupRepo.enqueue(trackKey, storageDeleteError, tx);
      }
      if (typeof tx?.$executeRaw === 'function') {
        await tx.$executeRaw`
          INSERT INTO "outbox" ("id", "event_type", "routing_key", "payload")
          VALUES (
            ${outboxEventId},
            ${'activity.deleted'},
            ${'activity.deleted'},
            ${JSON.stringify(deletedEnvelope)}::jsonb
          )
          ON CONFLICT ("id") DO NOTHING
        `;
      }
    });
  }

  async getInternalById(id: string): Promise<InternalActivityDetailDto> {
    const activity = await this.activityRepo.findById(id, false);
    if (!activity) {
      throw AppException.notFound('Activity');
    }

    const computedDistanceM = activity.distance_m ?? 0;

    return {
      id: activity.id,
      owner_id: activity.owner_id,
      owner_type: activity.owner_type,
      type: activity.activity_type,
      status: activity.status,
      started_at: activity.started_at.toISOString(),
      ended_at: activity.ended_at.toISOString(),
      duration_s: activity.duration_s,
      computed_distance_m: computedDistanceM,
      reported_distance_m: activity.reported_distance_m ?? computedDistanceM,
      point_count: activity.point_count,
      dropped_points: activity.dropped_points,
      steps: activity.steps,
      elevation_gain_m: activity.elevation_gain_m,
      avg_pace_s_per_km: activity.avg_pace_s_per_km,
      payload_hash: activity.payload_hash,
      splits: activity.splits.map((s) => s.split_s),
      device: {
        model: activity.device_model,
        app_version: activity.app_version,
        mock_location: activity.mock_location,
      },
      track_ref: activity.track_ref,
      track_available: activity.track_ref !== null,
      room_id: activity.room_id,
      source:
        activity.source?.trim() || (activity.activity_type === 'treadmill' ? 'manual' : 'gps'),
      coins_awarded: activity.outcome?.coins_awarded ?? null,
      route_polyline: activity.route_polyline ?? null,
      deleted_at: activity.deleted_at ? activity.deleted_at.toISOString() : null,
    };
  }

  async getInternalTrackStream(id: string): Promise<Readable> {
    const activity = await this.activityRepo.findById(id, false);
    if (!activity || !activity.track_ref) {
      throw AppException.notFound('Track');
    }
    return this.trackStorage.getStream(activity.track_ref);
  }

  private mapNeedsReviewDetail(activity: ActivityWithDetails): ActivityNeedsReviewDto {
    const isRun = activity.activity_type === 'run';
    const rawSplits = isRun ? activity.splits : [];
    const fastest =
      rawSplits.length > 0 ? Math.min(...rawSplits.map((s) => s.split_s).filter((s) => s > 0)) : 0;
    const splits = rawSplits.map((s) => ({
      km: s.km_index,
      seconds: s.split_s,
      pace_s: s.split_s,
      relative_pct: fastest > 0 ? Math.round((fastest / Math.max(1, s.split_s)) * 100) : 100,
    }));

    return {
      id: activity.id,
      type: activity.activity_type,
      status: 'needs_review',
      started_at: activity.started_at.toISOString(),
      distance_m: activity.distance_m,
      duration_s: activity.duration_s,
      appeal_available: true,
      coins_held: true,
      title: activity.title ?? null,
      note: activity.note ?? null,
      avg_pace_s_per_km: activity.avg_pace_s_per_km,
      best_km_pace: fastest > 0 ? fastest : null,
      steps: activity.steps ?? null,
      splits,
      route_preview:
        activity.activity_type === 'treadmill'
          ? null
          : buildNormalizedRoutePreview(activity.route_polyline),
      coins: {
        amount: Math.max(0, activity.outcome?.coins_awarded ?? activity.estimated_coins ?? 0),
        status: 'held',
      },
      level_cleared: null,
      can_share: false,
      share_disabled_reason: 'pending_review',
      can_appeal: true,
      appeal: null,
      can_delete: true,
      can_edit: true,
    };
  }

  private async mapPublicDetail(activity: ActivityWithDetails): Promise<ActivityDetailDto> {
    const isRun = activity.activity_type === 'run';
    const isTreadmill = activity.activity_type === 'treadmill';
    const rawSplits = isRun ? activity.splits : [];
    const fastest =
      rawSplits.length > 0 ? Math.min(...rawSplits.map((s) => s.split_s).filter((s) => s > 0)) : 0;
    const splits = rawSplits.map((s) => ({
      km: s.km_index,
      seconds: s.split_s,
      pace_s: s.split_s,
      relative_pct: fastest > 0 ? Math.round((fastest / Math.max(1, s.split_s)) * 100) : 100,
    }));

    let bestKmS: number | null = null;
    if (isRun && splits.length > 0) {
      bestKmS = Math.min(...splits.map((s) => s.seconds));
    }

    let routeUrl: string | null = null;
    if (isRun && activity.track_ref) {
      routeUrl = await this.trackStorage.signedGetUrl(
        activity.track_ref,
        this.config.signedUrlTtlS,
      );
    }

    const levelResult =
      activity.outcome && activity.outcome.level_cleared !== null
        ? {
            cleared: activity.outcome.level_cleared,
            new_level: activity.outcome.new_level,
          }
        : null;

    const levelCleared =
      activity.outcome?.level_cleared && activity.outcome.new_level !== null
        ? {
            level_order: activity.outcome.new_level,
            next_level_order: activity.outcome.new_level + 1,
            bonus_coins: 0,
          }
        : null;

    const coinsStatus: 'held' | 'released' | 'none' =
      activity.status === 'verified'
        ? (activity.outcome?.coins_awarded ?? 0) > 0
          ? 'released'
          : 'none'
        : activity.status === 'pending'
          ? (activity.estimated_coins ?? 0) > 0
            ? 'held'
            : 'none'
          : 'none';

    const coinsAmount =
      activity.status === 'verified'
        ? Math.max(0, activity.outcome?.coins_awarded ?? 0)
        : activity.status === 'pending'
          ? Math.max(0, activity.estimated_coins ?? 0)
          : 0;

    const canShare = activity.status === 'verified';
    const shareDisabledReason = canShare
      ? null
      : activity.status === 'rejected'
        ? 'rejected'
        : 'not_verified';

    return {
      id: activity.id,
      type: activity.activity_type,
      status: activity.status,
      started_at: activity.started_at.toISOString(),
      distance_m: activity.distance_m,
      duration_s: activity.duration_s,
      avg_pace_s_per_km: activity.avg_pace_s_per_km,
      best_km_s: bestKmS,
      splits,
      coins_awarded: activity.outcome?.coins_awarded ?? null,
      level_result: levelResult,
      route_url: routeUrl,
      title: activity.title ?? null,
      note: activity.note ?? null,
      best_km_pace: bestKmS,
      steps: activity.steps ?? null,
      route_preview: isTreadmill ? null : buildNormalizedRoutePreview(activity.route_polyline),
      coins: {
        amount: coinsAmount,
        status: coinsStatus,
      },
      level_cleared: levelCleared,
      can_share: canShare,
      share_disabled_reason: shareDisabledReason,
      can_appeal: false,
      appeal: null,
      can_delete: true,
      can_edit: activity.status !== 'rejected',
    };
  }
}

function parseOptionalEnum<T extends string>(
  raw: string | undefined,
  allowed: Set<string>,
  field: string,
): T | undefined {
  if (raw === undefined || raw === '') {
    return undefined;
  }
  if (!allowed.has(raw)) {
    throw AppException.validationFailed(`Invalid ${field}.`, [
      {
        field,
        rule: 'INVALID_ENUM',
        message: `${field} must be one of: ${Array.from(allowed).join(', ')}.`,
      },
    ]);
  }
  return raw as T;
}

function parseOptionalDate(raw: string | undefined, field: string): Date | undefined {
  if (raw === undefined || raw === '') {
    return undefined;
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw AppException.validationFailed(`Invalid ${field} date.`, [
      { field, rule: 'INVALID_DATE', message: `${field} must be a valid ISO timestamp.` },
    ]);
  }
  return date;
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined || raw === '') {
    return 20;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw AppException.validationFailed('limit must be an integer between 1 and 100.', [
      {
        field: 'limit',
        rule: 'INVALID_LIMIT',
        message: 'limit must be an integer between 1 and 100.',
      },
    ]);
  }
  return n;
}
