import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { OutboxService } from './outbox.service';
import { RabbitMQService } from './rabbitmq.service';

@Injectable()
export class OutboxRelayService {
  private readonly logger = new Logger(OutboxRelayService.name);
  private isProcessing = false;

  constructor(
    private readonly outbox: OutboxService,
    private readonly rabbitmq: RabbitMQService,
  ) {}

  @Interval(1000)
  async handleRelay(): Promise<void> {
    if (this.isProcessing) return;
    if (!this.rabbitmq.isConnected()) return;

    this.isProcessing = true;
    try {
      const pendingEvents = await this.outbox.findUnpublished(100);

      for (const event of pendingEvents) {
        try {
          const payloadBuffer = Buffer.from(JSON.stringify(event.payload));
          await this.rabbitmq.publish(event.topic, payloadBuffer);
          await this.outbox.markPublished(event.id);
        } catch (publishErr: unknown) {
          this.logger.error(
            `Failed to publish outbox event ${event.id} (topic: ${event.topic}): ${
              publishErr instanceof Error ? publishErr.message : String(publishErr)
            }`,
          );
          // Break to preserve order and retry on next tick
          break;
        }
      }
    } catch (err: unknown) {
      this.logger.error(
        `Error in outbox relay execution: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.isProcessing = false;
    }
  }
}
