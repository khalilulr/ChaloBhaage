import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ProgressionService } from '../progression/progression.service';

export interface StreakCloseoutJobResult {
  skipped: boolean;
  usersClosed: number;
}

@Injectable()
export class StreakCloseoutJob {
  private readonly logger = new Logger(StreakCloseoutJob.name);

  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly progressionService: ProgressionService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async runHourlyCloseoutJob(now = new Date()): Promise<StreakCloseoutJobResult> {
    const acquired = await this.txHelper.runInTransaction((tx) =>
      this.tryAcquireAdvisoryLock(tx, 'progression:job:streak_closeout'),
    );
    if (!acquired) {
      return { skipped: true, usersClosed: 0 };
    }

    const usersClosed = await this.progressionService.closePreviousDaysForUsers(now);
    if (usersClosed > 0) {
      this.logger.log({ usersClosed }, 'Closed previous streak days across user timezones');
    }
    return { skipped: false, usersClosed };
  }

  private async tryAcquireAdvisoryLock(
    tx: Prisma.TransactionClient,
    lockName: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtext(${lockName})) AS "locked"
    `;
    return rows[0]?.locked === true;
  }
}
