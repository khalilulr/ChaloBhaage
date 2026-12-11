import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';

@Injectable()
export class ProcessedEventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
  ) {}

  async exists(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx ?? this.prisma;
    const row = await client.processedEvent.findUnique({
      where: { event_id: eventId },
      select: { event_id: true },
    });
    return row !== null;
  }

  async markProcessed(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx ?? this.prisma;
    const inserted = await client.$executeRaw`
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
    return this.txHelper.runInTransaction(async (tx) => {
      const claimed = await this.markProcessed(eventId, tx);
      if (!claimed) {
        return { executed: false };
      }
      const result = await fn(tx);
      return { executed: true, result };
    });
  }
}
