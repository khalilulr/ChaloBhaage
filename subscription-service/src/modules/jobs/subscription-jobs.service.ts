import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { MetricsService } from '../../common/metrics/metrics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { SubscriptionPersistenceService } from '../subscriptions/subscription-persistence.service';

export interface ExpiryJobResult {
  skipped: boolean;
  expiredCount: number;
  affectedUsers: number;
  eventsEmitted: number;
}

@Injectable()
export class SubscriptionJobsService {
  private readonly logger = new Logger(SubscriptionJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly persistence: SubscriptionPersistenceService,
    private readonly metrics: MetricsService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async runExpiryJob(now = new Date()): Promise<ExpiryJobResult> {
    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'subscription:job:expiry');
      if (!acquired) {
        return { skipped: true, expiredCount: 0, affectedUsers: 0, eventsEmitted: 0 };
      }

      const expiredRows = await tx.$queryRaw<Array<{ id: string; user_id: string }>>`
        UPDATE "subscriptions"
        SET "status" = 'expired',
            "auto_renew" = false,
            "updated_at" = ${now}
        WHERE "status" IN ('active', 'grace')
          AND "current_period_end" <= ${now}
        RETURNING "id", "user_id"
      `;

      if (expiredRows.length === 0) {
        return { skipped: false, expiredCount: 0, affectedUsers: 0, eventsEmitted: 0 };
      }

      const userIds = Array.from(new Set(expiredRows.map((r) => r.user_id)));
      let eventsEmitted = 0;

      for (const userId of userIds) {
        const res = await this.persistence.recomputeUserPremiumInTx(tx, userId, { now });
        if (res.event_emitted) {
          eventsEmitted += 1;
        }
      }

      this.metrics.subscriptionsExpiredTotal.inc(expiredRows.length);
      this.logger.log(
        {
          expired_count: expiredRows.length,
          affected_users: userIds.length,
          events_emitted: eventsEmitted,
        },
        'Subscription expiry job completed',
      );

      return {
        skipped: false,
        expiredCount: expiredRows.length,
        affectedUsers: userIds.length,
        eventsEmitted,
      };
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
