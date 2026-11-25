import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { generateEventId } from '../common/ids/generate-id';

export interface OutboxPayload {
  event_type: string;
  routing_key: string;
  payload: Prisma.InputJsonValue;
}

/** Writes events to the outbox table. Must be called inside the same DB transaction. */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);

  constructor(private readonly prisma: PrismaService) {}

  async write(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    event: OutboxPayload,
  ): Promise<void> {
    const id = generateEventId();
    await tx.outbox.create({
      data: {
        id,
        event_type: event.event_type,
        routing_key: event.routing_key,
        payload: event.payload as Prisma.InputJsonValue,
      },
    });
    this.logger.debug({ event_id: id, event_type: event.event_type }, 'Outbox event written');
  }
}
