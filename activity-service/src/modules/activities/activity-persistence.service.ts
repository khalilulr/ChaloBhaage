import * as fs from 'fs';
import * as path from 'path';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Ajv, { ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { AppConfig } from '../../common/config/app.config';
import { generateActivityId, generateEventId } from '../../common/ids/generate-id';
import { computeTrackDistance } from '../../domain/geo/distance';
import { computeElevationGain } from '../../domain/geo/elevation';
import { decideIdempotency, hashCanonicalPayload } from '../../domain/idempotency/idempotency';
import { computeAvgPace } from '../../domain/metrics/pace';
import { computeSplits } from '../../domain/metrics/splits';
import { douglasPeucker } from '../../domain/polyline/douglas-peucker';
import { encodePolyline } from '../../domain/polyline/encoder';
import { ActivityType, TrackPoint } from '../../domain/types';
import { ActivityValidationError } from '../../domain/validation/activity-validator';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  ACTIVITY_REPOSITORY,
  ActivityRepository,
  ActivityWithDetails,
} from '../../repositories/activity.repository.interface';
import { encodeTrack } from '../tracks/track-codec';
import { buildTrackKey, TRACK_STORAGE, TrackStorage } from '../tracks/track-storage.interface';
import { COIN_ESTIMATOR, CoinEstimator, StubCoinEstimator } from './coin-estimator';

export interface SaveNewActivityInput {
  owner_id: string;
  owner_type?: 'guest' | 'user';
  client_run_id: string;
  activity_type: ActivityType;
  started_at: Date;
  ended_at: Date;
  duration_s: number;
  reported_distance_m?: number | null;
  distance_m?: number | null;
  steps?: number | null;
  source?: string | null;
  room_id?: string | null;
  device_model?: string | null;
  app_version?: string | null;
  mock_location?: boolean;
  track?: TrackPoint[];
  trace_id?: string;
}

export type SaveNewActivityResult =
  | { status: 'created'; activity: ActivityWithDetails }
  | { status: 'replayed'; activity: ActivityWithDetails }
  | { status: 'conflict' }
  | { status: 'id-taken' };

export interface SaveRoomPartialActivityInput {
  owner_id: string;
  owner_type?: 'guest' | 'user';
  client_run_id: string;
  activity_type: 'run' | 'walk';
  room_id: string;
  started_at: Date;
  ended_at: Date;
  duration_s: number;
  distance_m: number;
  track?: TrackPoint[];
}

export type SaveRoomPartialActivityResult =
  { status: 'created' | 'replayed'; activity: ActivityWithDetails } | { status: 'id-taken' };

function loadSubmittedSchemaValidator(): ValidateFunction {
  const candidates = [
    path.resolve(__dirname, '../../../contracts/activity.submitted.v1.json'),
    path.resolve(__dirname, '../../../../contracts/activity.submitted.v1.json'),
    path.resolve(process.cwd(), 'contracts/activity.submitted.v1.json'),
  ];
  const schemaPath = candidates.find((p) => fs.existsSync(p));
  if (!schemaPath) {
    throw new Error('Contract schema contracts/activity.submitted.v1.json not found.');
  }
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8')) as Record<string, unknown>;
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

@Injectable()
export class ActivityPersistenceService {
  private readonly logger = new Logger(ActivityPersistenceService.name);
  private readonly validateSubmittedEvent: ValidateFunction;
  private readonly coinEstimator: CoinEstimator;

  constructor(
    @Inject(ACTIVITY_REPOSITORY) private readonly activityRepo: ActivityRepository,
    @Inject(TRACK_STORAGE) private readonly trackStorage: TrackStorage,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    @Optional() @Inject(COIN_ESTIMATOR) coinEstimator?: CoinEstimator,
  ) {
    this.validateSubmittedEvent = loadSubmittedSchemaValidator();
    this.coinEstimator = coinEstimator ?? new StubCoinEstimator(config);
  }

  /**
   * Implements section 9 persistence flow:
   * 1. Check idempotency using client_run_id + canonical payload hash.
   * 2. Upload compressed track to object storage (skipped for treadmill).
   * 3. Persist activity, splits, and schema-validated outbox event in one DB transaction.
   * 4. On concurrent client_run_id unique violation (P2002), clean up loser object,
   *    load winning row, and apply domain idempotency decision.
   */
  async saveNewActivity(input: SaveNewActivityInput): Promise<SaveNewActivityResult> {
    const payloadHash = hashCanonicalPayload({
      activity_type: input.activity_type,
      client_run_id: input.client_run_id,
      started_at: input.started_at.toISOString(),
      ended_at: input.ended_at.toISOString(),
      duration_s: input.duration_s,
      reported_distance_m: input.reported_distance_m ?? null,
      distance_m: input.distance_m ?? null,
      steps: input.steps ?? null,
      source: input.source ?? null,
      room_id: input.room_id ?? null,
      mock_location: Boolean(input.mock_location),
      track: input.track ?? null,
    });

    // 1. Pre-check existing activity before uploading object
    const existing = await this.activityRepo.findByClientRunId(input.client_run_id);
    if (existing) {
      return this.resolveConflictOrReplay(existing, input.owner_id, payloadHash);
    }

    const activityId = generateActivityId();
    const isTreadmill = input.activity_type === 'treadmill';

    let distanceM: number | null = null;
    let elevationGainM: number | null = null;
    let avgPace: number | null = null;
    let routePolyline: string | null = null;
    let trackRef: string | null = null;
    let pointCount = 0;
    let droppedPoints = 0;
    let splits: Array<{ km_index: number; split_s: number }> = [];
    let estimatedCoins = 0;

    if (isTreadmill) {
      distanceM = input.distance_m ?? input.reported_distance_m ?? null;
      estimatedCoins = this.coinEstimator.estimate({
        activity_type: input.activity_type,
        distance_m: distanceM,
      });
    } else {
      const points = input.track ?? [];
      pointCount = points.length;
      const distResult = computeTrackDistance(points);
      distanceM = distResult.computed_distance_m;
      if (distanceM > this.config.maxDistanceM) {
        throw new ActivityValidationError(
          'INVALID_DISTANCE',
          `Computed track distance (${Math.round(distanceM)} m) exceeds maximum of ${this.config.maxDistanceM} m.`,
          'track',
        );
      }
      droppedPoints = distResult.dropped_points;
      elevationGainM = computeElevationGain(points);
      avgPace = computeAvgPace(input.duration_s, distanceM);
      splits = input.activity_type === 'run' ? computeSplits(points) : [];

      const simplified = douglasPeucker(distResult.kept_points);
      routePolyline = simplified.length >= 2 ? encodePolyline(simplified) : null;
      estimatedCoins = this.coinEstimator.estimate({
        activity_type: input.activity_type,
        distance_m: distanceM,
      });

      // 2. Encode & upload track before opening the DB transaction
      const { buffer } = await encodeTrack(points);
      trackRef = buildTrackKey(activityId, input.started_at);
      await this.trackStorage.put(trackRef, buffer);
    }

    const eventId = generateEventId();
    const mockLocation = Boolean(input.mock_location);
    const resolvedDistanceM = distanceM ?? 0;
    const outboxEnvelope = {
      event_id: eventId,
      type: 'activity.submitted',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'activity-service',
      trace_id: input.trace_id ?? '',
      payload: {
        activity_id: activityId,
        owner_id: input.owner_id,
        owner_type: input.owner_type ?? 'user',
        type: input.activity_type,
        source: input.source?.trim() || (isTreadmill ? 'manual' : 'gps'),
        started_at: input.started_at.toISOString(),
        ended_at: input.ended_at.toISOString(),
        distance_m: resolvedDistanceM,
        reported_distance_m: input.reported_distance_m ?? resolvedDistanceM,
        computed_distance_m: resolvedDistanceM,
        duration_s: input.duration_s,
        steps: input.steps ?? null,
        avg_pace_s_per_km: avgPace,
        splits: splits.map((s) => s.split_s),
        point_count: pointCount,
        dropped_points: droppedPoints,
        device: {
          model: input.device_model ?? null,
          app_version: input.app_version ?? null,
          mock_location: mockLocation,
        },
        room_id: input.room_id ?? null,
        track_available: trackRef !== null,
      },
    };

    if (!this.validateSubmittedEvent(outboxEnvelope)) {
      throw new Error(
        `activity.submitted payload failed contract schema validation: ${JSON.stringify(
          this.validateSubmittedEvent.errors,
        )}`,
      );
    }

    // 3. Single DB transaction: activity + splits + outbox
    try {
      const created = await this.txHelper.runInTransaction((tx) =>
        this.activityRepo.create(
          {
            id: activityId,
            owner_id: input.owner_id,
            owner_type: input.owner_type ?? 'user',
            client_run_id: input.client_run_id,
            payload_hash: payloadHash,
            activity_type: input.activity_type,
            started_at: input.started_at,
            ended_at: input.ended_at,
            duration_s: input.duration_s,
            distance_m: distanceM,
            reported_distance_m: input.reported_distance_m ?? null,
            elevation_gain_m: elevationGainM,
            avg_pace_s_per_km: avgPace,
            route_polyline: routePolyline,
            track_ref: trackRef,
            point_count: pointCount,
            dropped_points: droppedPoints,
            steps: input.steps ?? null,
            source: input.source ?? null,
            room_id: input.room_id ?? null,
            estimated_coins: estimatedCoins,
            device_model: input.device_model ?? null,
            app_version: input.app_version ?? null,
            mock_location: mockLocation,
            splits,
            outbox: {
              id: eventId,
              event_type: 'activity.submitted',
              routing_key: 'activity.submitted',
              payload: outboxEnvelope as unknown as Prisma.InputJsonValue,
            },
          },
          tx,
        ),
      );

      return { status: 'created', activity: created };
    } catch (err) {
      if (isUniqueClientRunIdError(err)) {
        // Race loser: remove our duplicate object if we uploaded one, then inspect the winner
        if (trackRef) {
          await this.trackStorage.delete(trackRef).catch((delErr) => {
            this.logger.warn(
              { track_ref: trackRef, err: String(delErr) },
              'Failed cleaning up duplicate object after client_run_id race',
            );
          });
        }
        const winner = await this.activityRepo.findByClientRunId(input.client_run_id);
        if (winner) {
          return this.resolveConflictOrReplay(winner, input.owner_id, payloadHash);
        }
      }
      throw err;
    }
  }

  /**
   * Persists a partial run/walk saved when a runner leaves a live race early.
   * Status is set to terminal 'left' with no verification outbox event so coins/levels
   * are not awarded, while remaining visible in history and race results.
   */
  async saveRoomPartialActivity(
    input: SaveRoomPartialActivityInput,
  ): Promise<SaveRoomPartialActivityResult> {
    const existing = await this.activityRepo.findByClientRunId(input.client_run_id);
    if (existing) {
      if (existing.owner_id !== input.owner_id) {
        return { status: 'id-taken' };
      }
      return { status: 'replayed', activity: existing };
    }

    const activityId = generateActivityId();
    const safeDurationS = Math.max(0, Math.round(input.duration_s));
    const safeDistanceM = Math.max(0, input.distance_m);
    const payloadHash = hashCanonicalPayload({
      kind: 'room_partial',
      client_run_id: input.client_run_id,
      room_id: input.room_id,
      owner_id: input.owner_id,
      distance_m: safeDistanceM,
      duration_s: safeDurationS,
    });

    const points = input.track ?? [];
    let pointCount = 0;
    let droppedPoints = 0;
    let elevationGainM: number | null = null;
    let routePolyline: string | null = null;
    let trackRef: string | null = null;

    if (points.length > 0) {
      pointCount = points.length;
      const distResult = computeTrackDistance(points);
      droppedPoints = distResult.dropped_points;
      elevationGainM = computeElevationGain(points);
      const simplified = douglasPeucker(distResult.kept_points);
      routePolyline = simplified.length >= 2 ? encodePolyline(simplified) : null;
      const { buffer } = await encodeTrack(points);
      trackRef = buildTrackKey(activityId, input.started_at);
      await this.trackStorage.put(trackRef, buffer);
    }

    const avgPace =
      safeDistanceM > 0 && safeDurationS > 0 ? computeAvgPace(safeDurationS, safeDistanceM) : null;

    try {
      const created = await this.txHelper.runInTransaction((tx) =>
        this.activityRepo.create(
          {
            id: activityId,
            owner_id: input.owner_id,
            owner_type: input.owner_type ?? 'user',
            client_run_id: input.client_run_id,
            payload_hash: payloadHash,
            activity_type: input.activity_type,
            status: 'left',
            started_at: input.started_at,
            ended_at: input.ended_at,
            duration_s: safeDurationS,
            distance_m: safeDistanceM,
            reported_distance_m: safeDistanceM,
            elevation_gain_m: elevationGainM,
            avg_pace_s_per_km: avgPace,
            route_polyline: routePolyline,
            track_ref: trackRef,
            point_count: pointCount,
            dropped_points: droppedPoints,
            steps: null,
            source: 'room_leave',
            room_id: input.room_id,
            estimated_coins: 0,
            device_model: null,
            app_version: null,
            mock_location: false,
            splits: [],
          },
          tx,
        ),
      );
      return { status: 'created', activity: created };
    } catch (err) {
      if (isUniqueClientRunIdError(err)) {
        if (trackRef) {
          await this.trackStorage.delete(trackRef).catch((delErr) => {
            this.logger.warn(
              { track_ref: trackRef, err: String(delErr) },
              'Failed cleaning up duplicate room partial track object',
            );
          });
        }
        const winner = await this.activityRepo.findByClientRunId(input.client_run_id);
        if (winner) {
          if (winner.owner_id !== input.owner_id) {
            return { status: 'id-taken' };
          }
          return { status: 'replayed', activity: winner };
        }
      }
      throw err;
    }
  }

  private resolveConflictOrReplay(
    existing: ActivityWithDetails,
    ownerId: string,
    payloadHash: string,
  ): SaveNewActivityResult {
    const decision = decideIdempotency(
      {
        id: existing.id,
        owner_id: existing.owner_id,
        payload_hash: existing.payload_hash,
      },
      ownerId,
      payloadHash,
    );

    if (decision.action === 'replay') {
      return { status: 'replayed', activity: existing };
    }
    if (decision.action === 'conflict' && decision.code === 'CLIENT_RUN_ID_TAKEN') {
      return { status: 'id-taken' };
    }
    return { status: 'conflict' };
  }
}

function isUniqueClientRunIdError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const prismaErr = err as { code?: string };
  return prismaErr.code === 'P2002';
}
