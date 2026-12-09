import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';

export type RunOnceResult<T> = { executed: true; result: T } | { executed: false };

@Injectable()
export class ProcessedEventsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
  ) {}

  async exists(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx ?? this.prisma;
    const row = await client.processedEvent.findUnique({
      where: { eventId },
      select: { eventId: true },
    });
    return row !== null;
  }

  async markProcessed(eventId: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.$executeRaw`
      INSERT INTO "processed_events" ("event_id")
      VALUES (${eventId})
      ON CONFLICT ("event_id") DO NOTHING
    `;
  }

  /**
   * Executes `fn` inside a transaction only if `eventId` has not yet been recorded in `processed_events`.
   * Atomic INSERT ... ON CONFLICT DO NOTHING RETURNING guarantees concurrent safety.
   */
  async runOnce<T>(
    eventId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<RunOnceResult<T>> {
    return this.txHelper.runInTransaction(async (tx) => {
      const inserted = await tx.$queryRaw<Array<{ event_id: string }>>`
        INSERT INTO "processed_events" ("event_id")
        VALUES (${eventId})
        ON CONFLICT ("event_id") DO NOTHING
        RETURNING "event_id"
      `;
      if (inserted.length === 0) {
        return { executed: false };
      }
      const result = await fn(tx);
      return { executed: true, result };
    });
  }
}
