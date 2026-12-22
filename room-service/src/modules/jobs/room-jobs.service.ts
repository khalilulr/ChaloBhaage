import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { RoomConfigService } from '../../common/config/room-config.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { RoomsService } from '../rooms/rooms.service';

export interface RoomPurgeJobResult {
  skipped: boolean;
  deletedRooms: number;
}

export interface IdleLobbyCloseResult {
  skipped: boolean;
  closedRooms: number;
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
    private readonly roomConfigService: RoomConfigService,
    private readonly roomsService: RoomsService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async runIdleLobbyCloseJob(now = new Date(), batchSize = 100): Promise<IdleLobbyCloseResult> {
    if (process.env['SKIP_DB_CONNECT'] === 'true') {
      return { skipped: true, closedRooms: 0 };
    }

    const acquired = await this.txHelper.runInTransaction(async (tx) =>
      this.tryAcquireAdvisoryLock(tx, 'room:job:close_idle_lobbies'),
    );
    if (!acquired) {
      return { skipped: true, closedRooms: 0 };
    }

    const closedRooms = await this.roomsService.closeIdleLobbies(now, batchSize);
    if (closedRooms > 0) {
      this.logger.log({ closed_rooms: closedRooms }, 'Closed idle lobby rooms');
    }
    return { skipped: false, closedRooms };
  }

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async runRoomPurgeJob(now = new Date(), batchSize = 100): Promise<RoomPurgeJobResult> {
    const cfg = await this.roomConfigService.getSettings();
    const cutoff = new Date(now.getTime() - cfg.finished_retention_days * MS_PER_DAY);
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
              AND ("status" IN ('finished', 'cancelled') OR "closed_at" IS NOT NULL)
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
