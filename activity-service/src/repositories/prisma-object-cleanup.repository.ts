import { Injectable } from '@nestjs/common';
import { ObjectCleanup, Prisma } from '@prisma/client';
import { generateCleanupId } from '../common/ids/generate-id';
import { PrismaService } from '../prisma/prisma.service';
import { ObjectCleanupRepository } from './object-cleanup.repository.interface';

@Injectable()
export class PrismaObjectCleanupRepository implements ObjectCleanupRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async enqueue(
    key: string,
    lastError?: string | null,
    tx?: Prisma.TransactionClient,
  ): Promise<ObjectCleanup> {
    const db = this.client(tx);
    return db.objectCleanup.create({
      data: {
        id: generateCleanupId(),
        key,
        last_error: lastError ?? null,
      },
    });
  }

  async listAll(tx?: Prisma.TransactionClient): Promise<ObjectCleanup[]> {
    const db = this.client(tx);
    return db.objectCleanup.findMany({ orderBy: { created_at: 'asc' } });
  }
}
