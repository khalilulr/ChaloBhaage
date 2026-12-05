import { Prisma } from '@prisma/client';

export const PROCESSED_EVENTS_REPOSITORY = Symbol('PROCESSED_EVENTS_REPOSITORY');

export interface ProcessedEventsRepository {
  exists(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  markProcessed(eventId: string, tx?: Prisma.TransactionClient): Promise<boolean>;

  /**
   * Executes `fn` at most once for `eventId` inside one interactive transaction.
   * Duplicate deliveries skip `fn`; errors in `fn` roll back the processed_events insert.
   */
  runOnce<T>(
    eventId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<{ executed: boolean; result?: T }>;
}
