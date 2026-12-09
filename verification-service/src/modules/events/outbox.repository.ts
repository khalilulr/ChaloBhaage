import { Injectable } from '@nestjs/common';
import { Outbox, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export interface OutboxInsertInput {
  id: string;
  topic: string;
  payload: unknown;
}

@Injectable()
export class OutboxRepository {
  constructor(private readonly prisma: PrismaService) {}

  async insertIdempotent(input: OutboxInsertInput, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.$executeRaw`
      INSERT INTO "outbox" ("id", "topic", "payload")
      VALUES (${input.id}, ${input.topic}, ${JSON.stringify(input.payload)}::jsonb)
      ON CONFLICT ("id") DO NOTHING
    `;
  }

  async requeueById(id: string, tx?: Prisma.TransactionClient): Promise<number> {
    const client = tx ?? this.prisma;
    return client.$executeRaw`
      UPDATE "outbox"
      SET "published_at" = NULL
      WHERE "id" = ${id}
    `;
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Outbox | null> {
    const client = tx ?? this.prisma;
    return client.outbox.findUnique({ where: { id } });
  }

  async fetchUnpublished(limit: number, tx: Prisma.TransactionClient): Promise<Outbox[]> {
    return tx.$queryRaw<Outbox[]>`
      SELECT "id", "topic", "payload", "created_at" AS "createdAt", "published_at" AS "publishedAt"
      FROM "outbox"
      WHERE "published_at" IS NULL
      ORDER BY "created_at" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `;
  }

  async markPublished(id: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`
      UPDATE "outbox"
      SET "published_at" = NOW()
      WHERE "id" = ${id}
    `;
  }
}
