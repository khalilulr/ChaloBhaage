import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { RabbitMQService } from '../outbox/rabbitmq.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserRepository } from '../repositories/user.repository';
import { MergeRequestRepository } from '../repositories/merge-request.repository';

interface IncomingEvent<T = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id?: string;
  payload: T;
}

interface PremiumChangedPayload {
  user_id: string;
  premium: boolean;
}

interface AccountMergeAckedPayload {
  merge_id: string;
  service: string;
}

@Injectable()
export class EventConsumerService implements OnModuleInit {
  private readonly logger = new Logger(EventConsumerService.name);

  constructor(
    private readonly rabbitmq: RabbitMQService,
    private readonly prisma: PrismaService,
    private readonly userRepo: UserRepository,
    private readonly mergeRequestRepo: MergeRequestRepository,
  ) {}

  async onModuleInit() {
    await this.subscribeToEvents();
  }

  private async subscribeToEvents() {
    // 1. Consume premium.changed
    await this.rabbitmq.subscribe(
      'premium.changed',
      'identity.premium.changed.queue',
      async (content, ack, nack) => {
        try {
          const event: IncomingEvent<PremiumChangedPayload> = JSON.parse(content);
          await this.handlePremiumChanged(event);
          ack();
        } catch (err: unknown) {
          this.logger.error(
            `Failed processing premium.changed: ${err instanceof Error ? err.message : String(err)}`,
          );
          // Requeue only on unexpected runtime errors
          nack(false);
        }
      },
    );

    // 2. Consume account.merge.acked
    await this.rabbitmq.subscribe(
      'account.merge.acked',
      'identity.account.merge.acked.queue',
      async (content, ack, nack) => {
        try {
          const event: IncomingEvent<AccountMergeAckedPayload> = JSON.parse(content);
          await this.handleAccountMergeAcked(event);
          ack();
        } catch (err: unknown) {
          this.logger.error(
            `Failed processing account.merge.acked: ${err instanceof Error ? err.message : String(err)}`,
          );
          nack(false);
        }
      },
    );
  }

  /**
   * Idempotent consumer for premium.changed
   */
  async handlePremiumChanged(event: IncomingEvent<PremiumChangedPayload>): Promise<void> {
    if (!event.event_id || !event.payload?.user_id) {
      this.logger.warn(`Malformed premium.changed event skipped: ${JSON.stringify(event)}`);
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // Check processed_events for idempotency
      const processed = await tx.processedEvent.findUnique({
        where: { eventId: event.event_id },
      });

      if (processed) {
        this.logger.debug(`Event ${event.event_id} already processed. Skipping.`);
        return;
      }

      // Update users.premium
      await this.userRepo.updatePremium(event.payload.user_id, event.payload.premium, tx);

      // Record event as processed
      await tx.processedEvent.create({
        data: { eventId: event.event_id },
      });

      this.logger.log(
        `Updated user ${event.payload.user_id} premium=${event.payload.premium} (event ${event.event_id})`,
      );
    });
  }

  /**
   * Idempotent consumer for account.merge.acked
   */
  async handleAccountMergeAcked(event: IncomingEvent<AccountMergeAckedPayload>): Promise<void> {
    if (!event.event_id || !event.payload?.merge_id || !event.payload?.service) {
      this.logger.warn(`Malformed account.merge.acked event skipped: ${JSON.stringify(event)}`);
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // Check processed_events for idempotency
      const processed = await tx.processedEvent.findUnique({
        where: { eventId: event.event_id },
      });

      if (processed) {
        this.logger.debug(`Event ${event.event_id} already processed. Skipping.`);
        return;
      }

      // Record event as processed
      await tx.processedEvent.create({
        data: { eventId: event.event_id },
      });

      // Remove the acknowledged service inside the same transaction
      const updated = await this.mergeRequestRepo.removeService(
        event.payload.merge_id,
        event.payload.service,
        tx,
      );

      if (updated) {
        this.logger.log(
          `Removed service ${event.payload.service} from merge ${event.payload.merge_id}. State: ${updated.state}, Remaining: [${updated.pendingServices.join(', ')}]`,
        );
      }
    });
  }
}
