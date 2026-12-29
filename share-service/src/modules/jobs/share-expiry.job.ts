import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class ShareExpiryJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ShareExpiryJob.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULER'] === 'true') {
      return;
    }
    const intervalMs = Math.max(1000, Number(process.env['EXPIRY_JOB_INTERVAL_MS'] ?? '300000'));
    this.timer = setInterval(() => {
      this.runOnce().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Share expiry sweep failed',
        );
      });
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Marks overdue active share cards as `expired` (idempotent; safe to re-run).
   */
  async runOnce(now = new Date()): Promise<{ expiredCount: number }> {
    if (this.running) {
      return { expiredCount: 0 };
    }
    this.running = true;
    try {
      const updated = await this.prisma.share.updateMany({
        where: {
          status: 'active',
          revoked_at: null,
          expires_at: { lte: now },
        },
        data: {
          status: 'expired',
        },
      });
      if (updated.count > 0) {
        this.logger.log({ expired_count: updated.count }, 'Expired overdue share cards');
      }
      return { expiredCount: updated.count };
    } finally {
      this.running = false;
    }
  }
}
