import { Readable } from 'stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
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
import { TRACK_STORAGE, TrackStorage } from '../tracks/track-storage.interface';
import { decodeCursor, encodeCursor } from './cursor';
import {
  ActivityDetailDto,
  ActivityListResponseDto,
  ActivityNeedsReviewDto,
  ActivitySummaryDto,
  InternalActivityDetailDto,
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
  ) {}

  async getById(
    id: string,
    subject: CurrentSubject,
  ): Promise<ActivityDetailDto | ActivityNeedsReviewDto> {
    const activity = await this.activityRepo.findById(id, false);
    if (!activity || activity.owner_id !== subject.sub) {
      throw AppException.notFound('Activity');
    }

    if (activity.status === 'needs_review') {
      return {
        id: activity.id,
        type: activity.activity_type,
        status: 'needs_review',
        started_at: activity.started_at.toISOString(),
        distance_m: activity.distance_m,
        duration_s: activity.duration_s,
        appeal_available: true,
        coins_held: true,
      };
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

    await this.txHelper.runInTransaction(async (tx) => {
      await this.activityRepo.softDelete(id, subject.sub, tx);
      if (trackKey && storageDeleteError !== null) {
        await this.cleanupRepo.enqueue(trackKey, storageDeleteError, tx);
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

  private async mapPublicDetail(activity: ActivityWithDetails): Promise<ActivityDetailDto> {
    const isRun = activity.activity_type === 'run';
    const splits = isRun
      ? activity.splits.map((s) => ({ km: s.km_index, seconds: s.split_s }))
      : [];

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
