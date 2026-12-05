import { Outbox, Prisma } from '@prisma/client';

export const OUTBOX_REPOSITORY = Symbol('OUTBOX_REPOSITORY');

export interface OutboxInsertInput {
  id: string;
  event_type: string;
  routing_key: string;
  payload: Prisma.InputJsonValue;
}

export interface OutboxRepository {
  insert(event: OutboxInsertInput, tx: Prisma.TransactionClient): Promise<Outbox>;

  fetchUnpublished(limit: number, tx?: Prisma.TransactionClient): Promise<Outbox[]>;

  markPublished(id: string, tx?: Prisma.TransactionClient): Promise<void>;

  incrementAttempt(id: string, error: string, tx?: Prisma.TransactionClient): Promise<void>;
}
