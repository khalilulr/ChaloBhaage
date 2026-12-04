import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { GuestRepository } from '../repositories/guest.repository';
import { OutboxService } from '../outbox/outbox.service';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class GuestExpiryJob {
  private readonly logger = new Logger(GuestExpiryJob.name);

  constructor(
    private readonly guestRepo: GuestRepository,
    private readonly outboxService: OutboxService,
    private readonly prisma: PrismaService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async handleGuestExpiry(): Promise<void> {
    const expiredGuests = await this.guestRepo.findExpiredActive();
    if (expiredGuests.length === 0) return;

    this.logger.log(`Found ${expiredGuests.length} expired guests to process`);

    for (const guest of expiredGuests) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await this.guestRepo.markExpired(guest.id, tx);
          await this.outboxService.writeEvent(tx, {
            topic: 'subject.deleted',
            payload: {
              subject_id: guest.id,
              subject_type: 'guest',
            },
          });
        });
      } catch (err: unknown) {
        this.logger.error(
          `Failed to process expiry for guest ${guest.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }
}
