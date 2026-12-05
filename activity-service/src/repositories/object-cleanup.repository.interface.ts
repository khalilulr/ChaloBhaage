import { ObjectCleanup, Prisma } from '@prisma/client';

export const OBJECT_CLEANUP_REPOSITORY = Symbol('OBJECT_CLEANUP_REPOSITORY');

export interface ObjectCleanupRepository {
  enqueue(
    key: string,
    lastError?: string | null,
    tx?: Prisma.TransactionClient,
  ): Promise<ObjectCleanup>;

  listAll(tx?: Prisma.TransactionClient): Promise<ObjectCleanup[]>;
}
