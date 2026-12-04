import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class IdempotencyCleanupJob {
  private readonly logger = new Logger(IdempotencyCleanupJob.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async handleCleanup(): Promise<void> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    try {
      const result = await this.prisma.idempotencyKey.deleteMany({
        where: {
          createdAt: {
            lt: cutoff,
          },
        },
      });
      if (result.count > 0) {
        this.logger.log(`Purged ${result.count} expired idempotency keys (>24h old)`);
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to clean up idempotency keys: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
