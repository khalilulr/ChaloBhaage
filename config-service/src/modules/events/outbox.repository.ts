import { Injectable } from '@nestjs/common';
import { Outbox, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export interface OutboxInsertInput {
  id: string;
  event_type: string;
  routing_key: string;
  payload: Prisma.InputJsonValue;
}

@Injectable()
export class PrismaOutboxRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async insert(event: OutboxInsertInput, tx: Prisma.TransactionClient): Promise<Outbox> {
    return tx.outbox.create({
      data: {
        id: event.id,
        event_type: event.event_type,
        routing_key: event.routing_key,
        payload: event.payload,
      },
    });
  }

  async fetchUnpublished(limit: number, tx?: Prisma.TransactionClient): Promise<Outbox[]> {
    const db = this.client(tx);
    return db.$queryRaw<Outbox[]>`
      SELECT *
      FROM "outbox"
      WHERE "published_at" IS NULL
      ORDER BY "created_at" ASC, "id" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `;
  }

  async markPublished(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const db = this.client(tx);
    await db.outbox.update({
      where: { id },
      data: { published_at: new Date(), error: null },
    });
  }

  async incrementAttempt(id: string, error: string, tx?: Prisma.TransactionClient): Promise<void> {
    const db = this.client(tx);
    await db.outbox.update({
      where: { id },
      data: {
        attempts: { increment: 1 },
        error,
      },
    });
  }
}
