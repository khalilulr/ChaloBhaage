import { Injectable } from '@nestjs/common';
import { Outbox, Prisma } from '@prisma/client';
import { generateId } from '../common/ids/generate-id';
import { PrismaOutboxRepository } from '../repositories/prisma-outbox.repository';

export interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id: string;
  payload: T;
}

@Injectable()
export class OutboxService {
  constructor(private readonly outboxRepo: PrismaOutboxRepository) {}

  async writeEvent(
    tx: Prisma.TransactionClient,
    event: {
      eventType: string;
      routingKey?: string;
      payload: Record<string, unknown>;
      traceId?: string;
    },
  ): Promise<Outbox> {
    const eventId = generateId.event();
    const envelope: EventEnvelope = {
      event_id: eventId,
      type: event.eventType,
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'admin-service',
      trace_id: event.traceId ?? '',
      payload: event.payload,
    };

    return this.outboxRepo.insert(
      {
        id: eventId,
        event_type: event.eventType,
        routing_key: event.routingKey ?? event.eventType,
        payload: envelope as unknown as Prisma.InputJsonValue,
      },
      tx,
    );
  }
}
