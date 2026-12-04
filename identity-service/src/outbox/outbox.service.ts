import { Injectable } from '@nestjs/common';
import { Outbox, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { generateId } from '../common/ids/generate-id';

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
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Writes an event into the outbox table inside the caller's transaction.
   */
  async writeEvent(
    tx: Prisma.TransactionClient,
    event: {
      topic: string;
      payload: Record<string, unknown>;
      traceId?: string;
    },
  ): Promise<Outbox> {
    const envelope: EventEnvelope = {
      event_id: generateId.event(),
      type: event.topic,
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'identity-service',
      trace_id: event.traceId ?? '',
      payload: event.payload,
    };

    return tx.outbox.create({
      data: {
        id: envelope.event_id,
        topic: event.topic,
        payload: envelope as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Fetches batch of unpublished outbox events in strict insertion order.
   */
  async findUnpublished(limit = 100): Promise<Outbox[]> {
    return this.prisma.outbox.findMany({
      where: {
        publishedAt: null,
      },
      orderBy: {
        createdAt: 'asc',
      },
      take: limit,
    });
  }

  /**
   * Marks outbox row as published.
   */
  async markPublished(id: string): Promise<void> {
    await this.prisma.outbox.update({
      where: { id },
      data: {
        publishedAt: new Date(),
      },
    });
  }
}
