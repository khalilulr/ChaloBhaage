import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { toUtcDateString } from '../../domain';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AreaRanksService } from '../progression/area-ranks.service';

export interface AreaRankSnapshotJobResult {
  skipped: boolean;
  snapshotDate: string;
  rowsWritten: number;
}

@Injectable()
export class AreaRankSnapshotJob {
  private readonly logger = new Logger(AreaRankSnapshotJob.name);

  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly areaRanksService: AreaRanksService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async runDailySnapshotJob(now = new Date()): Promise<AreaRankSnapshotJobResult> {
    const snapshotDate = toUtcDateString(now);

    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'progression:job:area_rank_snapshots');
      if (!acquired) {
        return {
          skipped: true,
          snapshotDate,
          rowsWritten: 0,
        };
      }

      const rowsWritten = await this.areaRanksService.captureDailySnapshotsInTx(
        tx,
        snapshotDate,
        now,
      );
      if (rowsWritten > 0) {
        this.logger.log({ snapshotDate, rowsWritten }, 'Captured daily area rank snapshots');
      }
      return {
        skipped: false,
        snapshotDate,
        rowsWritten,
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
