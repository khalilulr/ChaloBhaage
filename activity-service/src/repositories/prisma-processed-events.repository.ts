import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ProcessedEventsRepository } from './processed-events.repository.interface';

@Injectable()
export class PrismaProcessedEventsRepository implements ProcessedEventsRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async exists(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const db = this.client(tx);
    const row = await db.processedEvent.findUnique({
      where: { event_id: eventId },
      select: { event_id: true },
    });
    return row !== null;
  }

  async markProcessed(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const db = this.client(tx);
    // ON CONFLICT DO NOTHING prevents transaction abort on duplicate delivery
    const inserted = await db.$executeRaw`
      INSERT INTO "processed_events" ("event_id")
      VALUES (${eventId})
      ON CONFLICT ("event_id") DO NOTHING
    `;
    return Number(inserted) === 1;
  }

  async runOnce<T>(
    eventId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<{ executed: boolean; result?: T }> {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await this.markProcessed(eventId, tx);
      if (!claimed) {
        return { executed: false };
      }
      const result = await fn(tx);
      return { executed: true, result };
    });
  }
}
