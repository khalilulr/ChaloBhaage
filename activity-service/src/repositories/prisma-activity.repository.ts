import { Injectable } from '@nestjs/common';
import { Activity, ActivityStatus, ActivityType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  applyVerificationEvent,
  ActivityStatus as DomainStatus,
} from '../domain/state-machine/activity-status';
import {
  ActivityRepository,
  ActivityTypeSummary,
  ActivityWithDetails,
  ApplyStatusEventInput,
  ApplyStatusEventResult,
  CreateActivityInput,
  ListByOwnerQuery,
  ListByOwnerResult,
  OwnerSummary,
} from './activity.repository.interface';

@Injectable()
export class PrismaActivityRepository implements ActivityRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async create(
    input: CreateActivityInput,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails> {
    const exec = async (db: Prisma.TransactionClient): Promise<ActivityWithDetails> => {
      const created = await db.activity.create({
        data: {
          id: input.id,
          owner_id: input.owner_id,
          owner_type: input.owner_type ?? 'user',
          client_run_id: input.client_run_id,
          payload_hash: input.payload_hash,
          activity_type: input.activity_type,
          status: input.status ?? 'pending',
          started_at: input.started_at,
          ended_at: input.ended_at,
          duration_s: input.duration_s,
          distance_m: input.distance_m,
          reported_distance_m: input.reported_distance_m,
          elevation_gain_m: input.elevation_gain_m,
          avg_pace_s_per_km: input.avg_pace_s_per_km,
          route_polyline: input.route_polyline,
          track_ref: input.track_ref,
          point_count: input.point_count ?? 0,
          dropped_points: input.dropped_points,
          steps: input.steps,
          source: input.source,
          room_id: input.room_id,
          estimated_coins: input.estimated_coins,
          device_model: input.device_model,
          app_version: input.app_version,
          mock_location: input.mock_location ?? false,
          splits:
            input.splits.length > 0
              ? {
                  create: input.splits.map((s) => ({
                    km_index: s.km_index,
                    split_s: s.split_s,
                  })),
                }
              : undefined,
        },
        include: { splits: { orderBy: { km_index: 'asc' } }, outcome: true },
      });

      if (input.outbox) {
        await db.outbox.create({
          data: {
            id: input.outbox.id,
            event_type: input.outbox.event_type,
            routing_key: input.outbox.routing_key,
            payload: input.outbox.payload,
          },
        });
      }

      return created;
    };

    if (tx) {
      return exec(tx);
    }
    return this.prisma.$transaction((trx) => exec(trx));
  }

  async findById(
    id: string,
    includeDeleted = false,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails | null> {
    const db = this.client(tx);
    return db.activity.findFirst({
      where: {
        id,
        ...(includeDeleted ? {} : { deleted_at: null }),
      },
      include: { splits: { orderBy: { km_index: 'asc' } }, outcome: true },
    });
  }

  async findByClientRunId(
    clientRunId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails | null> {
    const db = this.client(tx);
    return db.activity.findUnique({
      where: { client_run_id: clientRunId },
      include: { splits: { orderBy: { km_index: 'asc' } }, outcome: true },
    });
  }

  async countPendingByOwner(ownerId: string, tx?: Prisma.TransactionClient): Promise<number> {
    const db = this.client(tx);
    return db.activity.count({
      where: {
        owner_id: ownerId,
        status: 'pending',
        deleted_at: null,
      },
    });
  }

  async listByOwner(
    query: ListByOwnerQuery,
    tx?: Prisma.TransactionClient,
  ): Promise<ListByOwnerResult> {
    const db = this.client(tx);
    const take = query.limit + 1;

    const conditions: Prisma.Sql[] = [
      Prisma.sql`"owner_id" = ${query.owner_id}`,
      Prisma.sql`"deleted_at" IS NULL`,
    ];

    if (query.activity_type) {
      conditions.push(Prisma.sql`"activity_type" = ${query.activity_type}::"ActivityType"`);
    }
    if (query.status) {
      conditions.push(Prisma.sql`"status" = ${query.status}::"ActivityStatus"`);
    }
    if (query.from) {
      conditions.push(Prisma.sql`"started_at" >= ${query.from}`);
    }
    if (query.to) {
      conditions.push(Prisma.sql`"started_at" <= ${query.to}`);
    }
    if (query.cursor) {
      conditions.push(
        Prisma.sql`("started_at", "id") < (${query.cursor.started_at}, ${query.cursor.id})`,
      );
    }

    const whereSql = Prisma.join(conditions, ' AND ');
    const rows = await db.$queryRaw<Activity[]>(
      Prisma.sql`
        SELECT *
        FROM "activities"
        WHERE ${whereSql}
        ORDER BY "started_at" DESC, "id" DESC
        LIMIT ${take}
      `,
    );

    const hasMore = rows.length > query.limit;
    const items = hasMore ? rows.slice(0, query.limit) : rows;
    const last = items[items.length - 1];
    const nextCursor =
      hasMore && last ? { started_at: new Date(last.started_at), id: last.id } : null;

    return { items, next_cursor: nextCursor, has_more: hasMore };
  }

  async getSummaryByOwner(
    ownerId: string,
    range?: { from?: Date; to?: Date },
    tx?: Prisma.TransactionClient,
  ): Promise<OwnerSummary> {
    const db = this.client(tx);

    const conditions: Prisma.Sql[] = [
      Prisma.sql`"owner_id" = ${ownerId}`,
      Prisma.sql`"status" = 'verified'::"ActivityStatus"`,
      Prisma.sql`"deleted_at" IS NULL`,
    ];
    if (range?.from) {
      conditions.push(Prisma.sql`"started_at" >= ${range.from}`);
    }
    if (range?.to) {
      conditions.push(Prisma.sql`"started_at" <= ${range.to}`);
    }
    const whereSql = Prisma.join(conditions, ' AND ');

    const grouped = await db.$queryRaw<
      Array<{
        activity_type: ActivityType;
        cnt: bigint;
        total_distance: number | null;
        total_duration: bigint | null;
        total_elevation: number | null;
      }>
    >(
      Prisma.sql`
        SELECT
          "activity_type",
          COUNT(*)::bigint AS cnt,
          COALESCE(SUM("distance_m"), 0) AS total_distance,
          COALESCE(SUM("duration_s"), 0)::bigint AS total_duration,
          COALESCE(SUM("elevation_gain_m"), 0) AS total_elevation
        FROM "activities"
        WHERE ${whereSql}
        GROUP BY "activity_type"
      `,
    );

    const emptySummary = (): ActivityTypeSummary => ({
      count: 0,
      distance_m: 0,
      duration_s: 0,
      elevation_gain_m: 0,
    });

    const byType: Record<ActivityType, ActivityTypeSummary> = {
      run: emptySummary(),
      walk: emptySummary(),
      treadmill: emptySummary(),
    };

    for (const row of grouped) {
      byType[row.activity_type] = {
        count: Number(row.cnt),
        distance_m: Number(row.total_distance ?? 0),
        duration_s: Number(row.total_duration ?? 0),
        elevation_gain_m: Number(row.total_elevation ?? 0),
      };
    }

    const best5kRows = await db.$queryRaw<Array<{ best_5km: bigint | null }>>(
      Prisma.sql`
        SELECT MIN(window_sum)::bigint AS best_5km
        FROM (
          SELECT
            SUM(s."split_s") OVER (
              PARTITION BY s."activity_id"
              ORDER BY s."km_index"
              ROWS BETWEEN 4 PRECEDING AND CURRENT ROW
            ) AS window_sum,
            COUNT(*) OVER (
              PARTITION BY s."activity_id"
              ORDER BY s."km_index"
              ROWS BETWEEN 4 PRECEDING AND CURRENT ROW
            ) AS window_cnt,
            (s."km_index" - MIN(s."km_index") OVER (
              PARTITION BY s."activity_id"
              ORDER BY s."km_index"
              ROWS BETWEEN 4 PRECEDING AND CURRENT ROW
            )) AS km_span
          FROM "splits" s
          INNER JOIN "activities" a ON a."id" = s."activity_id"
          WHERE a."owner_id" = ${ownerId}
            AND a."status" = 'verified'::"ActivityStatus"
            AND a."activity_type" = 'run'::"ActivityType"
            AND a."deleted_at" IS NULL
            ${range?.from ? Prisma.sql`AND a."started_at" >= ${range.from}` : Prisma.empty}
            ${range?.to ? Prisma.sql`AND a."started_at" <= ${range.to}` : Prisma.empty}
        ) w
        WHERE w.window_cnt = 5 AND w.km_span = 4
      `,
    );

    const best5km = best5kRows[0]?.best_5km;
    return {
      by_type: byType,
      best_5km_s: best5km !== null && best5km !== undefined ? Number(best5km) : null,
    };
  }

  async softDelete(id: string, ownerId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const db = this.client(tx);
    const updated = await db.$executeRaw`
      UPDATE "activities"
      SET
        "deleted_at" = COALESCE("deleted_at", NOW()),
        "track_ref" = NULL,
        "route_polyline" = NULL,
        "updated_at" = NOW()
      WHERE "id" = ${id} AND "owner_id" = ${ownerId}
    `;
    return updated > 0;
  }

  async applyStatusEvent(
    input: ApplyStatusEventInput,
    tx?: Prisma.TransactionClient,
  ): Promise<ApplyStatusEventResult> {
    const db = this.client(tx);
    const current = await db.activity.findUnique({
      where: { id: input.activity_id },
      select: { id: true, status: true, last_event_at: true },
    });

    if (!current) {
      return { applied: false, reason: 'not_found' };
    }

    const decision = applyVerificationEvent({
      currentStatus: current.status as DomainStatus,
      lastEventAt: current.last_event_at,
      nextStatus: input.next_status as DomainStatus,
      occurredAt: input.occurred_at,
      allowAppealOverride: input.allow_appeal_override,
    });

    if (!decision.applied) {
      return {
        applied: false,
        reason: decision.reason,
        status: decision.status as ActivityStatus,
      };
    }

    // Optimistic concurrency guard on status + last_event_at so concurrent updates cannot both win
    const rowsUpdated = await db.$executeRaw`
      UPDATE "activities"
      SET
        "status" = ${decision.status}::"ActivityStatus",
        "last_event_at" = ${decision.lastEventAt},
        "updated_at" = NOW()
      WHERE "id" = ${input.activity_id}
        AND "status" = ${current.status}::"ActivityStatus"
        AND "last_event_at" IS NOT DISTINCT FROM ${current.last_event_at}
    `;

    if (rowsUpdated === 0) {
      return { applied: false, reason: 'conflict' };
    }

    return {
      applied: true,
      status: decision.status as ActivityStatus,
      last_event_at: decision.lastEventAt,
    };
  }

  async repointOwner(
    guestId: string,
    userId: string,
    batchSize: number,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    const db = this.client(tx);
    const updated = await db.$executeRaw`
      UPDATE "activities"
      SET
        "owner_id" = ${userId},
        "owner_type" = 'user'::"OwnerType",
        "updated_at" = NOW()
      WHERE "id" IN (
        SELECT "id"
        FROM "activities"
        WHERE "owner_id" = ${guestId}
        ORDER BY "created_at" ASC
        LIMIT ${batchSize}
      )
    `;
    return Number(updated);
  }

  async deleteByOwner(
    subjectId: string,
    batchSize: number,
    tx?: Prisma.TransactionClient,
  ): Promise<string[]> {
    const db = this.client(tx);
    const deleted = await db.$queryRaw<Array<{ track_ref: string | null }>>`
      DELETE FROM "activities"
      WHERE "id" IN (
        SELECT "id"
        FROM "activities"
        WHERE "owner_id" = ${subjectId}
        ORDER BY "created_at" ASC
        LIMIT ${batchSize}
      )
      RETURNING "track_ref"
    `;
    return deleted
      .map((r) => r.track_ref)
      .filter((ref): ref is string => ref !== null && ref.length > 0);
  }

  async findPendingOlderThan(
    minutes: number,
    limit: number,
    tx?: Prisma.TransactionClient,
  ): Promise<Activity[]> {
    const db = this.client(tx);
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);
    return db.$queryRaw<Activity[]>`
      SELECT *
      FROM "activities"
      WHERE "status" = 'pending'::"ActivityStatus"
        AND "created_at" < ${cutoff}
      ORDER BY "created_at" ASC
      LIMIT ${limit}
    `;
  }

  async findTrackRetentionCandidates(
    days: number,
    limit: number,
    tx?: Prisma.TransactionClient,
  ): Promise<Activity[]> {
    const db = this.client(tx);
    const cutoff = new Date(Date.now() - days * 86_400 * 1000);
    return db.$queryRaw<Activity[]>`
      SELECT *
      FROM "activities"
      WHERE "track_ref" IS NOT NULL
        AND "created_at" < ${cutoff}
      ORDER BY "created_at" ASC
      LIMIT ${limit}
    `;
  }

  async updateMetadata(
    id: string,
    ownerId: string,
    data: { title: string; note: string | null },
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityWithDetails | null> {
    const db = this.client(tx);
    const updated = await db.activity.updateMany({
      where: { id, owner_id: ownerId, deleted_at: null },
      data: {
        title: data.title,
        note: data.note,
      },
    });
    if (updated.count === 0) {
      return null;
    }
    return db.activity.findFirst({
      where: { id, owner_id: ownerId, deleted_at: null },
      include: { splits: { orderBy: { km_index: 'asc' } }, outcome: true },
    });
  }

  async sumTreadmillCoinsForDay(
    ownerId: string,
    dayStart: Date,
    dayEnd: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    const db = this.client(tx);
    const agg = await db.activity.aggregate({
      where: {
        owner_id: ownerId,
        activity_type: 'treadmill',
        deleted_at: null,
        status: { not: 'rejected' },
        started_at: { gte: dayStart, lt: dayEnd },
      },
      _sum: { estimated_coins: true },
    });
    return Number(agg._sum.estimated_coins ?? 0);
  }
}
