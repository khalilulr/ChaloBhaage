import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { generateEventId, generateRoomEventId } from '../../common/ids/generate-id';
import {
  AdjustedRoomResultsSummary,
  RoomMode,
  colorKeyForColor,
  computeAdjustedRoomResults,
  extractInitial,
  rankRaceResults,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { RedisService } from '../../redis/redis.service';
import { ContractValidatorService } from './contract-validator.service';

export type ActivityVerificationNextStatus =
  'pending' | 'verified' | 'needs_review' | 'rejected' | 'deleted';

interface LockedRoomSummary {
  id: string;
  mode: string;
  target_value: number;
  status: string;
  event_version: number;
  results_version: number;
  go_at: Date | null;
}

interface AffectedMemberPayload {
  member_id: string;
  subject_id: string;
  subject_type: 'guest' | 'user';
  previous_rank: number | null;
  new_rank: number | null;
  disqualified: boolean;
  restored: boolean;
  verification_state: string;
}

export interface ActivityResultSyncOutcome {
  applied: boolean;
  reason?: 'not_found' | 'left_runner' | 'stale_event' | 'already_deleted' | 'unchanged';
  room_id?: string;
  results_version?: number;
  ranks_changed?: boolean;
}

@Injectable()
export class ResultVerificationService {
  private readonly logger = new Logger(ResultVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    private readonly contracts: ContractValidatorService,
    private readonly redis: RedisService,
  ) {}

  async handleActivityOutcomeInTx(
    tx: Prisma.TransactionClient,
    params: {
      activityId: string;
      ownerId?: string | null;
      roomId?: string | null;
      nextStatus: ActivityVerificationNextStatus;
      occurredAt: Date;
      distanceM?: number;
      durationS?: number;
      endedAt?: Date;
      traceId?: string;
    },
  ): Promise<{
    outcome: ActivityResultSyncOutcome;
    wsBroadcast?: { roomId: string; payload: Record<string, unknown> };
  }> {
    // 1. Locate matching result by activity_id, or fallback by (room_id, owner_id)
    let matched = await tx.result.findFirst({
      where: { activity_id: params.activityId },
      select: { room_id: true, member_id: true },
    });

    if (!matched && params.roomId && params.ownerId) {
      const member = await tx.member.findFirst({
        where: {
          room_id: params.roomId,
          subject_id: params.ownerId,
          removed: false,
        },
        select: { id: true, room_id: true },
      });
      if (member) {
        const resByMember = await tx.result.findUnique({
          where: { room_id_member_id: { room_id: member.room_id, member_id: member.id } },
          select: { room_id: true, member_id: true, activity_id: true },
        });
        if (
          resByMember &&
          (!resByMember.activity_id || resByMember.activity_id === params.activityId)
        ) {
          matched = { room_id: resByMember.room_id, member_id: resByMember.member_id };
        }
      }
    }

    if (!matched) {
      return { outcome: { applied: false, reason: 'not_found' } };
    }

    return this.applyStatusChangeToResultInTx(tx, {
      roomId: matched.room_id,
      memberId: matched.member_id,
      attachActivityId: params.activityId,
      nextStatus: params.nextStatus,
      occurredAt: params.occurredAt,
      distanceM: params.distanceM,
      durationS: params.durationS,
      endedAt: params.endedAt,
      traceId: params.traceId,
    });
  }

  async reconcileLateUpload(params: {
    roomId: string;
    memberId: string;
    activityId: string;
    nextStatus?: ActivityVerificationNextStatus;
    distanceM: number;
    durationS?: number;
    endedAt?: Date;
    occurredAt?: Date;
    traceId?: string;
  }): Promise<{ distance_m: number; finish_s: number | null } | null> {
    const occurredAt = params.occurredAt ?? new Date();
    const res = await this.txHelper.runInTransaction(async (tx) => {
      const sync = await this.applyStatusChangeToResultInTx(tx, {
        roomId: params.roomId,
        memberId: params.memberId,
        attachActivityId: params.activityId,
        nextStatus: params.nextStatus ?? 'pending',
        occurredAt,
        distanceM: params.distanceM,
        durationS: params.durationS,
        endedAt: params.endedAt,
        traceId: params.traceId,
      });
      const updated = await tx.result.findUnique({
        where: { room_id_member_id: { room_id: params.roomId, member_id: params.memberId } },
        select: { distance_m: true, finish_s: true },
      });
      return { sync, updated };
    });

    if (res.sync.wsBroadcast) {
      await this.publishWsBroadcast(res.sync.wsBroadcast);
    }
    return res.updated ?? null;
  }

  async reconcileLiveActivityStatus(params: {
    roomId: string;
    memberId: string;
    nextStatus: ActivityVerificationNextStatus;
    occurredAt?: Date;
    traceId?: string;
  }): Promise<ActivityResultSyncOutcome> {
    const occurredAt = params.occurredAt ?? new Date();
    const res = await this.txHelper.runInTransaction((tx) =>
      this.applyStatusChangeToResultInTx(tx, {
        roomId: params.roomId,
        memberId: params.memberId,
        nextStatus: params.nextStatus,
        occurredAt,
        traceId: params.traceId,
      }),
    );

    if (res.wsBroadcast) {
      await this.publishWsBroadcast(res.wsBroadcast);
    }
    return res.outcome;
  }

  async publishWsBroadcast(wsBroadcast: {
    roomId: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    await this.redis
      .publishRoomFanout({
        roomId: wsBroadcast.roomId,
        channel: 'main',
        payload: wsBroadcast.payload,
      })
      .catch((err) => {
        this.logger.warn(
          { room_id: wsBroadcast.roomId, err: err instanceof Error ? err.message : String(err) },
          'Failed publishing room.results_updated fanout',
        );
      });
  }

  async applyStatusChangeToResultInTx(
    tx: Prisma.TransactionClient,
    params: {
      roomId: string;
      memberId: string;
      attachActivityId?: string;
      nextStatus: ActivityVerificationNextStatus;
      occurredAt: Date;
      distanceM?: number;
      durationS?: number;
      endedAt?: Date;
      traceId?: string;
    },
  ): Promise<{
    outcome: ActivityResultSyncOutcome;
    wsBroadcast?: { roomId: string; payload: Record<string, unknown> };
  }> {
    const roomRows = await tx.$queryRaw<LockedRoomSummary[]>`
      SELECT "id", "mode", "target_value", "status", "event_version", "results_version", "go_at"
      FROM "rooms"
      WHERE "id" = ${params.roomId}
      FOR UPDATE
    `;
    const room = roomRows[0];
    if (!room) {
      return { outcome: { applied: false, reason: 'not_found' } };
    }

    const rows = await tx.result.findMany({
      where: { room_id: room.id },
      include: { member: true },
      orderBy: [{ rank: 'asc' }, { member_id: 'asc' }],
    });

    const target = rows.find((r) => r.member_id === params.memberId);
    if (!target) {
      return { outcome: { applied: false, reason: 'not_found' } };
    }

    if (target.left_early || target.activity_status === 'left') {
      return { outcome: { applied: false, reason: 'left_runner', room_id: room.id } };
    }

    if (target.activity_status === 'deleted' && params.nextStatus !== 'deleted') {
      return { outcome: { applied: false, reason: 'already_deleted', room_id: room.id } };
    }

    if (
      target.last_event_at !== null &&
      params.occurredAt.getTime() <= target.last_event_at.getTime()
    ) {
      return { outcome: { applied: false, reason: 'stale_event', room_id: room.id } };
    }

    const mode = room.mode as RoomMode;
    const before = computeAdjustedRoomResults(
      mode,
      rows.map((r) => ({
        memberId: r.member_id,
        distanceM: r.distance_m,
        finishS: r.finish_s,
        leftEarly: r.left_early,
        originalRank: r.original_rank ?? r.rank,
        storedRank: r.rank,
        activityId: r.activity_id,
        activityStatus: r.activity_status,
      })),
      this.config.tieWindowM,
    );

    const effectiveActivityId = target.activity_id ?? params.attachActivityId ?? null;
    let effectiveDistanceM = target.distance_m;
    let effectiveFinishS = target.finish_s;
    let lateMetricsChanged = false;

    if (
      room.status === 'finished' &&
      params.distanceM !== undefined &&
      Number.isFinite(params.distanceM) &&
      (target.activity_id === null || target.activity_id === effectiveActivityId)
    ) {
      const candidateDistanceM = Math.max(target.distance_m, params.distanceM);
      let candidateFinishS = target.finish_s;
      if (
        mode === 'distance' &&
        candidateFinishS === null &&
        candidateDistanceM >= room.target_value
      ) {
        if (params.endedAt && room.go_at) {
          candidateFinishS = Math.max(
            1,
            Math.round((params.endedAt.getTime() - room.go_at.getTime()) / 1000),
          );
        } else if (params.durationS !== undefined && Number.isFinite(params.durationS)) {
          candidateFinishS = Math.max(1, Math.round(params.durationS));
        }
      }
      if (
        candidateDistanceM > target.distance_m ||
        (target.finish_s === null && candidateFinishS !== null)
      ) {
        effectiveDistanceM = candidateDistanceM;
        effectiveFinishS = candidateFinishS;
        lateMetricsChanged = true;
      }
    }

    const statusChanged =
      target.activity_status !== params.nextStatus ||
      target.activity_id !== effectiveActivityId ||
      lateMetricsChanged;

    await tx.result.update({
      where: { room_id_member_id: { room_id: room.id, member_id: target.member_id } },
      data: {
        activity_status: params.nextStatus,
        last_event_at: params.occurredAt,
        distance_m: effectiveDistanceM,
        finish_s: effectiveFinishS,
        ...(target.activity_id === null && effectiveActivityId !== null
          ? { activity_id: effectiveActivityId }
          : {}),
      },
    });

    if (!statusChanged || room.status !== 'finished') {
      return {
        outcome: {
          applied: statusChanged,
          reason: statusChanged ? undefined : 'unchanged',
          room_id: room.id,
          results_version: room.results_version,
          ranks_changed: false,
        },
      };
    }

    let updatedRows = rows.map((r) =>
      r.member_id === target.member_id
        ? {
            ...r,
            activity_status: params.nextStatus,
            activity_id: effectiveActivityId,
            distance_m: effectiveDistanceM,
            finish_s: effectiveFinishS,
          }
        : r,
    );

    if (lateMetricsChanged) {
      const reranked = rankRaceResults(
        mode,
        updatedRows.map((r) => ({
          memberId: r.member_id,
          distanceM: r.distance_m,
          finishS: r.finish_s,
          leftEarly: r.left_early,
        })),
        this.config.tieWindowM,
      );
      const rerankById = new Map(reranked.map((r) => [r.memberId, r]));
      updatedRows = updatedRows.map((r) => {
        const rr = rerankById.get(r.member_id);
        return rr ? { ...r, rank: rr.rank, tied: rr.tied } : r;
      });
      for (const rr of reranked) {
        await tx.result.update({
          where: { room_id_member_id: { room_id: room.id, member_id: rr.memberId } },
          data: { rank: rr.rank, tied: rr.tied },
        });
      }
    }
    const after = computeAdjustedRoomResults(
      mode,
      updatedRows.map((r) => ({
        memberId: r.member_id,
        distanceM: r.distance_m,
        finishS: r.finish_s,
        leftEarly: r.left_early,
        originalRank: r.original_rank ?? r.rank,
        storedRank: r.rank,
        activityId: r.activity_id,
        activityStatus: r.activity_status,
      })),
      this.config.tieWindowM,
    );

    const updatedRoom = await tx.room.update({
      where: { id: room.id },
      data: { results_version: { increment: 1 } },
      select: { results_version: true, event_version: true },
    });

    const memberById = new Map(updatedRows.map((r) => [r.member_id, r.member]));
    const beforeById = new Map(before.items.map((item) => [item.memberId, item]));
    const affectedMembers: AffectedMemberPayload[] = [];
    let ranksOrTiesChanged = false;

    for (const nextItem of after.items) {
      const prevItem = beforeById.get(nextItem.memberId);
      if (!prevItem || nextItem.leftEarly) {
        continue;
      }
      const prevDisq = prevItem.verificationState === 'disqualified';
      const nextDisq = nextItem.verificationState === 'disqualified';
      const rankChanged = prevItem.rank !== nextItem.rank;
      const tieChanged = prevItem.tied !== nextItem.tied;
      const becameVerifiedFinisher =
        (prevItem.verificationState === 'dnf' || prevItem.verificationState === 'pending') &&
        nextItem.verificationState === 'verified';
      if (
        rankChanged ||
        prevDisq !== nextDisq ||
        tieChanged ||
        becameVerifiedFinisher ||
        lateMetricsChanged
      ) {
        ranksOrTiesChanged = true;
      }
      if (rankChanged || prevDisq !== nextDisq || becameVerifiedFinisher) {
        const m = memberById.get(nextItem.memberId)!;
        affectedMembers.push({
          member_id: nextItem.memberId,
          subject_id: m.subject_id,
          subject_type: m.subject_type === 'guest' ? 'guest' : 'user',
          previous_rank: prevItem.rank,
          new_rank: nextItem.rank,
          disqualified: nextDisq,
          restored: prevDisq && !nextDisq,
          verification_state: nextItem.verificationState,
        });
      }
    }

    const podiumChanged =
      before.podiumIds.length !== after.podiumIds.length ||
      before.podiumIds.some((id, idx) => after.podiumIds[idx] !== id);

    if (!ranksOrTiesChanged && !podiumChanged) {
      return {
        outcome: {
          applied: true,
          room_id: room.id,
          results_version: updatedRoom.results_version,
          ranks_changed: false,
        },
      };
    }

    const targetAfter = after.items.find((i) => i.memberId === target.member_id);
    const targetBefore = beforeById.get(target.member_id);
    const reason: 'runner_disqualified' | 'runner_restored' | 'ranks_adjusted' =
      targetAfter?.verificationState === 'disqualified'
        ? 'runner_disqualified'
        : targetBefore?.verificationState === 'disqualified'
          ? 'runner_restored'
          : 'ranks_adjusted';

    const now = new Date();
    const bumpedRoom = await tx.room.update({
      where: { id: room.id },
      data: { event_version: { increment: 1 }, last_activity_at: now },
      select: { event_version: true },
    });
    const nextWsVersion = bumpedRoom.event_version;

    if (tx.roomEvent) {
      await tx.roomEvent.create({
        data: {
          id: generateRoomEventId(),
          room_id: room.id,
          version: nextWsVersion,
          type: 'room.results_updated',
          payload: {
            room_id: room.id,
            version: nextWsVersion,
            results_version: updatedRoom.results_version,
            reason,
            podium_ids: after.podiumIds,
            affected_members: affectedMembers,
          } as unknown as Prisma.InputJsonValue,
          created_at: now,
        },
      });
    }

    const participantUpdates = after.items
      .filter((r) => !r.leftEarly)
      .map((r) => {
        const m = memberById.get(r.memberId)!;
        const partStatus: 'valid' | 'disqualified' | 'dnf' =
          r.verificationState === 'disqualified'
            ? 'disqualified'
            : r.runnerStatus === 'dnf'
              ? 'dnf'
              : 'valid';
        return {
          member_id: r.memberId,
          subject_id: m.subject_id,
          subject_type: m.subject_type === 'guest' ? ('guest' as const) : ('user' as const),
          rank: r.rank,
          tied: r.tied,
          status: partStatus,
          activity_id: r.activityId,
          verification_state: r.verificationState,
        };
      });

    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type: 'room.results_updated',
      version: 1,
      occurred_at: now.toISOString(),
      producer: 'room-service',
      trace_id: params.traceId ?? '',
      payload: {
        room_id: room.id,
        results_version: updatedRoom.results_version,
        reason,
        trigger_activity_id: effectiveActivityId,
        trigger_subject_id: target.member.subject_id,
        podium_ids: after.podiumIds,
        affected_members: affectedMembers,
        participant_updates: participantUpdates,
      },
    };
    const validation = this.contracts.validate('room.results_updated', envelope);
    if (!validation.valid) {
      throw new Error(`Invalid room.results_updated contract payload: ${validation.reason}`);
    }

    await tx.outbox.create({
      data: {
        id: eventId,
        topic: 'room.results_updated',
        payload: envelope as unknown as Prisma.InputJsonValue,
      },
    });

    const runnersPayload = buildRunnersWsList(after, memberById);
    const wsPayload = {
      type: 'room.results_updated',
      room_id: room.id,
      version: nextWsVersion,
      results_version: updatedRoom.results_version,
      reason,
      podium_ids: after.podiumIds,
      pending_verification_count: after.pendingVerificationCount,
      runners: runnersPayload,
      server_now_ms: now.getTime(),
    };

    return {
      outcome: {
        applied: true,
        room_id: room.id,
        results_version: updatedRoom.results_version,
        ranks_changed: true,
      },
      wsBroadcast: {
        roomId: room.id,
        payload: wsPayload,
      },
    };
  }
}

function buildRunnersWsList(
  summary: AdjustedRoomResultsSummary,
  memberById: Map<string, { name: string; color: string }>,
) {
  return summary.items.map((r) => {
    const member = memberById.get(r.memberId);
    const name = member?.name ?? '';
    return {
      rank: r.rank,
      original_rank: r.originalRank,
      runner_id: r.memberId,
      display_name: name,
      initial: extractInitial(name),
      color_key: colorKeyForColor(member?.color ?? '#3B82F6'),
      status: r.runnerStatus,
      verification_state: r.verificationState,
      finish_time_s: r.finishS,
      distance_m: r.distanceM,
      tied: r.tied,
    };
  });
}
