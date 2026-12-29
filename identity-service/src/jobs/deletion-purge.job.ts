import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { OutboxService } from '../outbox/outbox.service';
import { PrismaService } from '../prisma/prisma.service';
import { SessionRepository } from '../repositories/session.repository';
import { UserRepository } from '../repositories/user.repository';

@Injectable()
export class DeletionPurgeJob {
  private readonly logger = new Logger(DeletionPurgeJob.name);
  private readonly graceDays: number;

  constructor(
    private readonly userRepo: UserRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly outboxService: OutboxService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.graceDays = this.config.get<number>('app.deletion.graceDays', 7);
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async handleDeletionPurge(): Promise<void> {
    const now = new Date();
    const cutoff = new Date(now.getTime() - this.graceDays * 24 * 60 * 60 * 1000);
    const overdueUsers = await this.userRepo.findOverdueDeleted(cutoff, now);

    if (overdueUsers.length === 0) return;

    this.logger.log(`Found ${overdueUsers.length} accounts past grace period to anonymize`);

    for (const user of overdueUsers) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await this.userRepo.anonymize(user.id, tx, now);
          await this.sessionRepo.revokeBySubject(user.id, tx);
          await this.outboxService.writeEvent(tx, {
            topic: 'subject.deleted',
            payload: {
              subject_id: user.id,
              subject_type: 'user',
            },
          });
        });
        this.logger.log(`Anonymized user ${user.id} after grace period`);
      } catch (err: unknown) {
        this.logger.error(
          `Failed to anonymize user ${user.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
}
