import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SessionRepository } from '../repositories/session.repository';

@Injectable()
export class SessionCleanupJob {
  private readonly logger = new Logger(SessionCleanupJob.name);

  constructor(private readonly sessionRepo: SessionRepository) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async handleSessionCleanup(): Promise<void> {
    try {
      const deletedCount = await this.sessionRepo.deleteExpired();
      if (deletedCount > 0) {
        this.logger.log(`Purged ${deletedCount} expired sessions from database`);
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to clean up expired sessions: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
