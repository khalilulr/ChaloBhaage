import { Inject, Injectable } from '@nestjs/common';
import { Prisma, SuspicionCounter } from '@prisma/client';
import { RISK_CONFIG_PROVIDER, RiskConfigProvider } from '../../common/config/risk-config.provider';
import { AppException } from '../../common/errors/app.exception';
import { generateBlockEventId } from '../../common/ids/generate-id';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from '../events/contract-validator.service';
import { OutboxRepository } from '../events/outbox.repository';

export type BlockEventReason =
  'limit_reached' | 'expired' | 'appeal_overturned' | 'manual_unblock' | 'review_cleared';

@Injectable()
export class CountersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    @Inject(RISK_CONFIG_PROVIDER) private readonly riskConfigProvider: RiskConfigProvider,
    private readonly outboxRepo: OutboxRepository,
    private readonly contracts: ContractValidatorService,
  ) {}

  async getCounter(
    userId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<SuspicionCounter | null> {
    const client = tx ?? this.prisma;
    return client.suspicionCounter.findUnique({ where: { userId } });
  }

  async getLevelAccess(
    userId: string,
    now = new Date(),
  ): Promise<{
    levels_available: boolean;
    blocked: boolean;
    blocked_until: string | null;
    confirmed_count: number;
    reason: 'suspicious_limit' | null;
  }> {
    const counter = await this.getCounter(userId);
    const blocked =
      counter?.blockedUntil !== null &&
      counter?.blockedUntil !== undefined &&
      counter.blockedUntil.getTime() > now.getTime();
    return {
      levels_available: !blocked,
      blocked,
      blocked_until: blocked && counter?.blockedUntil ? counter.blockedUntil.toISOString() : null,
      confirmed_count: counter?.confirmedCount ?? 0,
      reason: blocked ? 'suspicious_limit' : null,
    };
  }

  async getRiskProfile(userId: string) {
    const [access, counter, baselines, assessments, appeals, blockEvents] = await Promise.all([
      this.getLevelAccess(userId),
      this.getCounter(userId),
      this.prisma.userBaseline.findMany({
        where: { userId },
        orderBy: { type: 'asc' },
      }),
      this.prisma.assessment.findMany({
        where: { ownerId: userId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: 10,
      }),
      this.prisma.appeal.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
      }),
      this.prisma.levelsBlockEvent.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
      }),
    ]);

    return {
      user_id: userId,
      counter: {
        ...access,
        last_confirmed_at: counter?.lastConfirmedAt ? counter.lastConfirmedAt.toISOString() : null,
      },
      baselines: baselines.map((b) => ({
        type: b.type,
        runs_count: b.runsCount,
        avg_pace_s_per_km: b.avgPaceSPerKm,
        best_5k_s: b.best5kS,
        weekly_km: b.weeklyKm !== null ? Number(b.weeklyKm) : null,
      })),
      recent_assessments: assessments.map((a) => ({
        assessment_id: a.id,
        activity_id: a.activityId,
        activity_type: a.activityType,
        started_at: a.startedAt.toISOString(),
        distance_m: a.distanceM,
        duration_s: a.durationS,
        avg_pace_s_per_km: a.avgPaceSPerKm,
        risk_score: Number(a.riskScore),
        risk_level: a.riskLevel,
        verdict: a.verdict,
        review_state: a.reviewState,
        final_outcome: a.finalOutcome,
      })),
      appeals: appeals.map((ap) => ({
        id: ap.id,
        activity_id: ap.activityId,
        status: ap.status,
        reason: ap.reason,
        decided_by: ap.decidedBy,
        decision_note: ap.decisionNote,
        decided_at: ap.decidedAt ? ap.decidedAt.toISOString() : null,
        created_at: ap.createdAt.toISOString(),
      })),
      block_events: blockEvents.map((ev) => ({
        id: ev.id,
        blocked: ev.blocked,
        blocked_until: ev.blockedUntil ? ev.blockedUntil.toISOString() : null,
        reason: ev.reason,
        actor_id: ev.actorId,
        note: ev.note,
        created_at: ev.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Ensures a counter row exists for `userId` and acquires an exclusive row lock (`SELECT ... FOR UPDATE`)
   * so all decisions and block updates for the same user serialize cleanly.
   */
  async lockUserCounter(userId: string, tx: Prisma.TransactionClient): Promise<SuspicionCounter> {
    await tx.$executeRaw`
      INSERT INTO "suspicion_counters" ("user_id", "confirmed_count")
      VALUES (${userId}, 0)
      ON CONFLICT ("user_id") DO NOTHING
    `;
    await tx.$queryRaw`
      SELECT "user_id" FROM "suspicion_counters"
      WHERE "user_id" = ${userId}
      FOR UPDATE
    `;
    const row = await tx.suspicionCounter.findUnique({ where: { userId } });
    if (!row) {
      throw new Error(`Failed locking suspicion_counters row for ${userId}`);
    }
    return row;
  }

  async recordConfirmedSuspicious(
    params: {
      userId: string;
      actorId: string | null;
      note: string | null;
      now?: Date;
      traceId?: string;
    },
    tx: Prisma.TransactionClient,
  ): Promise<SuspicionCounter> {
    const now = params.now ?? new Date();
    const riskConfig = this.riskConfigProvider.getConfig();
    const current = await this.lockUserCounter(params.userId, tx);

    const nextCount = current.confirmedCount + 1;
    const shouldBlock = nextCount > riskConfig.suspicious_limit;
    const nextBlockedUntil = shouldBlock
      ? new Date(now.getTime() + riskConfig.suspicious_block_days * 24 * 60 * 60 * 1000)
      : current.blockedUntil;

    const updated = await tx.suspicionCounter.update({
      where: { userId: params.userId },
      data: {
        confirmedCount: nextCount,
        lastConfirmedAt: now,
        blockedUntil: nextBlockedUntil,
        updatedAt: now,
      },
    });

    if (shouldBlock && nextBlockedUntil) {
      await this.recordBlockTransition(
        {
          userId: params.userId,
          blocked: true,
          blockedUntil: nextBlockedUntil,
          reason: 'limit_reached',
          actorId: params.actorId,
          note: params.note,
          occurredAt: now,
          traceId: params.traceId,
        },
        tx,
      );
    }

    return updated;
  }

  async decrementOnOverturn(
    params: {
      userId: string;
      actorId: string | null;
      note: string | null;
      reason?: Extract<BlockEventReason, 'appeal_overturned' | 'review_cleared'>;
      now?: Date;
      traceId?: string;
    },
    tx: Prisma.TransactionClient,
  ): Promise<SuspicionCounter> {
    const now = params.now ?? new Date();
    const riskConfig = this.riskConfigProvider.getConfig();
    const current = await this.lockUserCounter(params.userId, tx);

    const nextCount = Math.max(0, current.confirmedCount - 1);
    const wasBlocked = current.blockedUntil !== null;
    const shouldLiftBlock = wasBlocked && nextCount <= riskConfig.suspicious_limit;
    const nextBlockedUntil = shouldLiftBlock ? null : current.blockedUntil;

    const updated = await tx.suspicionCounter.update({
      where: { userId: params.userId },
      data: {
        confirmedCount: nextCount,
        blockedUntil: nextBlockedUntil,
        updatedAt: now,
      },
    });

    if (shouldLiftBlock) {
      await this.recordBlockTransition(
        {
          userId: params.userId,
          blocked: false,
          blockedUntil: null,
          reason: params.reason ?? 'appeal_overturned',
          actorId: params.actorId,
          note: params.note,
          occurredAt: now,
          traceId: params.traceId,
        },
        tx,
      );
    }

    return updated;
  }

  async manualUnblock(params: {
    userId: string;
    actorId: string;
    note?: string | null;
    now?: Date;
    traceId?: string;
  }): Promise<SuspicionCounter> {
    const now = params.now ?? new Date();
    const trimmedNote = params.note?.trim() ?? null;

    return this.txHelper.runInTransaction(async (tx) => {
      const current = await this.lockUserCounter(params.userId, tx);
      const wasBlocked = current.blockedUntil !== null;

      const updated = await tx.suspicionCounter.update({
        where: { userId: params.userId },
        data: {
          confirmedCount: 0,
          blockedUntil: null,
          updatedAt: now,
        },
      });

      if (wasBlocked) {
        await this.recordBlockTransition(
          {
            userId: params.userId,
            blocked: false,
            blockedUntil: null,
            reason: 'manual_unblock',
            actorId: params.actorId,
            note: trimmedNote,
            occurredAt: now,
            traceId: params.traceId,
          },
          tx,
        );
      }

      return updated;
    });
  }

  async liftExpiredBlocks(now = new Date()): Promise<number> {
    const expiredUsers = await this.prisma.suspicionCounter.findMany({
      where: {
        blockedUntil: {
          not: null,
          lte: now,
        },
      },
      select: { userId: true },
    });

    let liftedCount = 0;
    for (const { userId } of expiredUsers) {
      const lifted = await this.txHelper.runInTransaction(async (tx) => {
        const current = await this.lockUserCounter(userId, tx);
        if (!current.blockedUntil || current.blockedUntil.getTime() > now.getTime()) {
          return false;
        }

        await tx.suspicionCounter.update({
          where: { userId },
          data: {
            confirmedCount: 0,
            blockedUntil: null,
            updatedAt: now,
          },
        });

        await this.recordBlockTransition(
          {
            userId,
            blocked: false,
            blockedUntil: null,
            reason: 'expired',
            actorId: null,
            note: 'Suspicious level block expired',
            occurredAt: now,
          },
          tx,
        );
        return true;
      });
      if (lifted) {
        liftedCount += 1;
      }
    }

    return liftedCount;
  }

  private async recordBlockTransition(
    params: {
      userId: string;
      blocked: boolean;
      blockedUntil: Date | null;
      reason: BlockEventReason;
      actorId: string | null;
      note: string | null;
      occurredAt: Date;
      traceId?: string;
    },
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const blockEventId = generateBlockEventId();
    await tx.levelsBlockEvent.create({
      data: {
        id: blockEventId,
        userId: params.userId,
        blocked: params.blocked,
        blockedUntil: params.blockedUntil,
        reason: params.reason,
        actorId: params.actorId,
        note: params.note,
        createdAt: params.occurredAt,
      },
    });

    const outboxEventId = `ev_${blockEventId}`;
    const envelope = {
      event_id: outboxEventId,
      type: 'user.levels_blocked.changed',
      version: 1,
      occurred_at: params.occurredAt.toISOString(),
      producer: 'verification-service',
      trace_id: params.traceId ?? '',
      payload: {
        user_id: params.userId,
        blocked: params.blocked,
        blocked_until: params.blockedUntil ? params.blockedUntil.toISOString() : null,
      },
    };

    const validation = this.contracts.validate('user.levels_blocked.changed', envelope);
    if (!validation.valid) {
      throw AppException.validationFailed(
        `Invalid outgoing user.levels_blocked.changed event: ${validation.reason}`,
      );
    }

    await this.outboxRepo.insertIdempotent(
      {
        id: outboxEventId,
        topic: 'user.levels_blocked.changed',
        payload: envelope,
      },
      tx,
    );
  }
}
