import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { MetricsService } from '../../common/metrics/metrics.service';
import { generateReconciliationId } from '../../common/ids/generate-id';
import { MS_PER_DAY } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { HoldsService } from '../holds/holds.service';

export interface ReconciliationMismatch {
  owner_id: string;
  balance: number;
  ledger_sum: number;
  diff: number;
}

export interface HoldExpiryJobResult {
  skipped: boolean;
  expiredCount: number;
}

export interface ReconciliationJobResult {
  skipped: boolean;
  runId: string | null;
  ownersChecked: number;
  mismatches: number;
  detail: ReconciliationMismatch[];
}

export interface ProcessedEventsCleanupResult {
  skipped: boolean;
  deletedCount: number;
}

const PROCESSED_EVENTS_RETENTION_DAYS = 30;

@Injectable()
export class WalletJobsService {
  private readonly logger = new Logger(WalletJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly holdsService: HoldsService,
    private readonly metrics: MetricsService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_1AM)
  async runHoldExpiryJob(now = new Date()): Promise<HoldExpiryJobResult> {
    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'wallet:job:hold_expiry');
      if (!acquired) {
        return { skipped: true, expiredCount: 0 };
      }
      const expiredCount = await this.holdsService.expireStaleHoldsInTx(tx, now);
      if (expiredCount > 0) {
        this.logger.log({ expired_count: expiredCount }, 'Expired stale activity holds');
      }
      return { skipped: false, expiredCount };
    });
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async runReconciliationJob(now = new Date(), batchSize = 500): Promise<ReconciliationJobResult> {
    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'wallet:job:reconciliation');
      if (!acquired) {
        return {
          skipped: true,
          runId: null,
          ownersChecked: 0,
          mismatches: 0,
          detail: [],
        };
      }

      const runId = generateReconciliationId();
      await tx.reconciliationRun.create({
        data: {
          id: runId,
          started_at: now,
        },
      });

      const limit = Math.max(1, batchSize);
      let lastOwner: string | null = null;
      let ownersChecked = 0;
      const detail: ReconciliationMismatch[] = [];

      while (true) {
        const ownerRows: Array<{ owner_id: string }> =
          lastOwner === null
            ? await tx.$queryRaw<Array<{ owner_id: string }>>`
                SELECT "owner_id"
                FROM (
                  SELECT "owner_id" FROM "balances"
                  UNION
                  SELECT DISTINCT "owner_id" FROM "ledger"
                ) owners
                ORDER BY "owner_id" ASC
                LIMIT ${limit}
              `
            : await tx.$queryRaw<Array<{ owner_id: string }>>`
                SELECT "owner_id"
                FROM (
                  SELECT "owner_id" FROM "balances" WHERE "owner_id" > ${lastOwner}
                  UNION
                  SELECT DISTINCT "owner_id" FROM "ledger" WHERE "owner_id" > ${lastOwner}
                ) owners
                ORDER BY "owner_id" ASC
                LIMIT ${limit}
              `;

        if (ownerRows.length === 0) {
          break;
        }

        const ownerIds: string[] = ownerRows.map((r) => r.owner_id);
        lastOwner = ownerIds[ownerIds.length - 1];

        const [balanceRows, ledgerSums] = await Promise.all([
          tx.balance.findMany({
            where: { owner_id: { in: ownerIds } },
            select: { owner_id: true, balance: true },
          }),
          tx.$queryRaw<Array<{ owner_id: string; total: number }>>`
            SELECT l."owner_id", COALESCE(SUM(l."delta"), 0)::int AS "total"
            FROM "ledger" l
            LEFT JOIN LATERAL (
              SELECT h."status"
              FROM "ledger_status_history" h
              WHERE h."ledger_id" = l."id"
              ORDER BY h."created_at" DESC, h."id" DESC
              LIMIT 1
            ) ls ON TRUE
            WHERE l."owner_id" IN (${Prisma.join(ownerIds)})
              AND COALESCE(ls."status", 'completed') IN ('completed', 'released')
            GROUP BY l."owner_id"
          `,
        ]);

        const balanceMap = new Map(balanceRows.map((b) => [b.owner_id, b.balance]));
        const sumMap = new Map(ledgerSums.map((s) => [s.owner_id, s.total]));

        for (const ownerId of ownerIds) {
          const balance = balanceMap.get(ownerId) ?? 0;
          const ledgerSum = sumMap.get(ownerId) ?? 0;
          ownersChecked += 1;
          if (balance !== ledgerSum) {
            const mismatch: ReconciliationMismatch = {
              owner_id: ownerId,
              balance,
              ledger_sum: ledgerSum,
              diff: balance - ledgerSum,
            };
            detail.push(mismatch);
            this.logger.warn(mismatch, 'Wallet reconciliation mismatch detected');
          }
        }

        if (ownerRows.length < limit) {
          break;
        }
      }

      const finishedAt = new Date();
      await tx.reconciliationRun.update({
        where: { id: runId },
        data: {
          finished_at: finishedAt,
          owners_checked: ownersChecked,
          mismatches: detail.length,
          detail: detail as unknown as Prisma.InputJsonValue,
        },
      });
      this.metrics.reconciliationMismatches.set(detail.length);

      return {
        skipped: false,
        runId,
        ownersChecked,
        mismatches: detail.length,
        detail,
      };
    });
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async runProcessedEventsCleanupJob(now = new Date()): Promise<ProcessedEventsCleanupResult> {
    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'wallet:job:processed_events_cleanup');
      if (!acquired) {
        return { skipped: true, deletedCount: 0 };
      }

      const cutoff = new Date(now.getTime() - PROCESSED_EVENTS_RETENTION_DAYS * MS_PER_DAY);
      const deleted = await tx.$executeRaw`
        DELETE FROM "processed_events"
        WHERE "processed_at" < ${cutoff}
      `;
      const deletedCount = Number(deleted);
      if (deletedCount > 0) {
        this.logger.log({ deleted_count: deletedCount }, 'Cleaned up old processed_events rows');
      }
      return { skipped: false, deletedCount };
    });
  }

  private async tryAcquireAdvisoryLock(
    tx: Prisma.TransactionClient,
    lockName: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtext(${lockName})) AS "acquired"
    `;
    return rows[0]?.acquired === true;
  }
}
