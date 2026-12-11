import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';

export interface RoomPurgeJobResult {
  skipped: boolean;
  deletedRooms: number;
}

export interface ProcessedEventsCleanupResult {
  skipped: boolean;
  deletedCount: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const PROCESSED_EVENTS_RETENTION_DAYS = 30;

@Injectable()
export class RoomJobsService {
  private readonly logger = new Logger(RoomJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async runRoomPurgeJob(now = new Date(), batchSize = 100): Promise<RoomPurgeJobResult> {
    const cutoff = new Date(now.getTime() - this.config.roomRetentionDays * MS_PER_DAY);
    const limit = Math.max(1, batchSize);

    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'room:job:purge_old_rooms');
      if (!acquired) {
        return { skipped: true, deletedRooms: 0 };
      }

      let deletedRooms = 0;
      while (true) {
        const deleted = await tx.$executeRaw`
          DELETE FROM "rooms"
          WHERE "id" IN (
            SELECT "id" FROM "rooms"
            WHERE "created_at" < ${cutoff}
            ORDER BY "created_at" ASC
            LIMIT ${limit}
          )
        `;
        const count = Number(deleted);
        deletedRooms += count;
        if (count < limit) {
          break;
        }
      }

      if (deletedRooms > 0) {
        this.logger.log({ deleted_rooms: deletedRooms, cutoff }, 'Purged expired rooms');
      }

      return { skipped: false, deletedRooms };
    });
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async runProcessedEventsCleanupJob(
    now = new Date(),
    batchSize = 500,
  ): Promise<ProcessedEventsCleanupResult> {
    const cutoff = new Date(now.getTime() - PROCESSED_EVENTS_RETENTION_DAYS * MS_PER_DAY);
    const limit = Math.max(1, batchSize);

    return this.txHelper.runInTransaction(async (tx) => {
      const acquired = await this.tryAcquireAdvisoryLock(tx, 'room:job:processed_events_cleanup');
      if (!acquired) {
        return { skipped: true, deletedCount: 0 };
      }

      let deletedCount = 0;
      while (true) {
        const deleted = await tx.$executeRaw`
          DELETE FROM "processed_events"
          WHERE "event_id" IN (
            SELECT "event_id" FROM "processed_events"
            WHERE "processed_at" < ${cutoff}
            LIMIT ${limit}
          )
        `;
        const count = Number(deleted);
        deletedCount += count;
        if (count < limit) {
          break;
        }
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
    return Boolean(rows[0]?.acquired);
  }
}
