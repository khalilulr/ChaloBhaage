import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { RecoveryBatchResult, SkipService } from '../levels/skip.service';

export interface SkipRecoveryJobResult extends RecoveryBatchResult {
  skipped: boolean;
}

@Injectable()
export class SkipRecoveryJob {
  private readonly logger = new Logger(SkipRecoveryJob.name);

  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly skipService: SkipService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async runSkipRecoveryJob(now = new Date()): Promise<SkipRecoveryJobResult> {
    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'progression:job:skip_recovery');
      if (!acquired) {
        return {
          skipped: true,
          checked: 0,
          completed: 0,
          failed: 0,
          refunded: 0,
          pending: 0,
        };
      }

      const result = await this.skipService.recoverStuckSkips(now);
      if (result.checked > 0) {
        this.logger.log(result, 'Processed stuck skip recovery batch');
      }
      return { skipped: false, ...result };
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
