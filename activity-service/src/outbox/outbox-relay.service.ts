import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Relay: periodically polls the outbox table for unpublished rows
 * and publishes them to RabbitMQ. Marks rows as published on success;
 * increments attempts and records error on failure (retried next tick).
 *
 * Full implementation in Step 6.
 */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    // Placeholder: relay loop started in Step 6
    this.logger.log('OutboxRelayService ready (stub)');
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
