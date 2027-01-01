import {
  Activity,
  ActivityOutcome,
  ActivityStatus,
  ActivityType,
  OwnerType,
  Prisma,
  Split,
} from '@prisma/client';

export const ACTIVITY_REPOSITORY = Symbol('ACTIVITY_REPOSITORY');

export interface ActivityWithDetails extends Activity {
  splits: Split[];
  outcome: ActivityOutcome | null;
}

export interface CreateActivityInput {
  id: string;
  owner_id: string;
  owner_type?: OwnerType;
  client_run_id: string;
  payload_hash: string;
  activity_type: ActivityType;
  status?: ActivityStatus;
  started_at: Date;
  ended_at: Date;
  duration_s: number;
  distance_m: number | null;
  reported_distance_m: number | null;
  elevation_gain_m: number | null;
  avg_pace_s_per_km: number | null;
  route_polyline: string | null;
  track_ref: string | null;
  point_count?: number;
  dropped_points: number;
  steps: number | null;
  source: string | null;
  room_id: string | null;
  estimated_coins: number;
  device_model: string | null;
  app_version: string | null;
  mock_location?: boolean;
  splits: Array<{ km_index: number; split_s: number }>;
  outbox?: {
    id: string;
    event_type: string;
    routing_key: string;
    payload: Prisma.InputJsonValue;
  };
}

export interface ListByOwnerCursor {
  started_at: Date;
  id: string;
}

export interface ListByOwnerQuery {
  owner_id: string;
  limit: number;
  cursor?: ListByOwnerCursor;
  activity_type?: ActivityType;
  status?: ActivityStatus;
  from?: Date;
  to?: Date;
}

export interface ListByOwnerResult {
  items: Activity[];
  next_cursor: ListByOwnerCursor | null;
  has_more: boolean;
}

export interface ActivityTypeSummary {
  count: number;
  distance_m: number;
  duration_s: number;
  elevation_gain_m: number;
}

export interface OwnerSummary {
  by_type: Record<ActivityType, ActivityTypeSummary>;
  best_5km_s: number | null;
}

export interface ApplyStatusEventInput {
  activity_id: string;
  next_status: ActivityStatus;
  occurred_at: Date;
  allow_appeal_override?: boolean;
}

export type ApplyStatusEventResult =
  | { applied: true; status: ActivityStatus; last_event_at: Date }
  | {
      applied: false;
      reason: 'not_found' | 'already_final' | 'stale_event' | 'invalid_transition' | 'conflict';
      status?: ActivityStatus;
    };

export interface ActivityRepository {
  create(input: CreateActivityInput, tx?: Prisma.TransactionClient): Promise<ActivityWithDetails>;

  findById(
    id: string,
    includeDeleted?: boolean,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails | null>;

  findByClientRunId(
    clientRunId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails | null>;

  countPendingByOwner(ownerId: string, tx?: Prisma.TransactionClient): Promise<number>;

  listByOwner(query: ListByOwnerQuery, tx?: Prisma.TransactionClient): Promise<ListByOwnerResult>;

  getSummaryByOwner(
    ownerId: string,
    range?: { from?: Date; to?: Date },
    tx?: Prisma.TransactionClient,
  ): Promise<OwnerSummary>;

  softDelete(id: string, ownerId: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  updateMetadata?(
    id: string,
    ownerId: string,
    data: { title: string; note: string | null },
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails | null>;

  sumTreadmillCoinsForDay?(
    ownerId: string,
    dayStart: Date,
    dayEnd: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<number>;

  applyStatusEvent(
    input: ApplyStatusEventInput,
    tx?: Prisma.TransactionClient,
  ): Promise<ApplyStatusEventResult>;

  repointOwner(
    guestId: string,
    userId: string,
    batchSize: number,
    tx?: Prisma.TransactionClient,
  ): Promise<number>;

  deleteByOwner(
    subjectId: string,
    batchSize: number,
    tx?: Prisma.TransactionClient,
  ): Promise<string[]>;

  findPendingOlderThan(
    minutes: number,
    limit: number,
    tx?: Prisma.TransactionClient,
  ): Promise<Activity[]>;

  findTrackRetentionCandidates(
    days: number,
    limit: number,
    tx?: Prisma.TransactionClient,
  ): Promise<Activity[]>;
}
