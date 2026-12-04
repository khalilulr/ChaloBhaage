import { Injectable } from '@nestjs/common';
import { Prisma, Session } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SessionRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    data: {
      id: string;
      familyId: string;
      subjectId: string;
      subjectType: 'guest' | 'user';
      refreshHash: string;
      deviceId?: string | null;
      expiresAt: Date;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<Session> {
    const client = tx ?? this.prisma;
    return client.session.create({
      data: {
        id: data.id,
        familyId: data.familyId,
        subjectId: data.subjectId,
        subjectType: data.subjectType,
        refreshHash: data.refreshHash,
        deviceId: data.deviceId ?? null,
        expiresAt: data.expiresAt,
      },
    });
  }

  async findValidByHash(hash: string, tx?: Prisma.TransactionClient): Promise<Session | null> {
    const client = tx ?? this.prisma;
    return client.session.findFirst({
      where: {
        refreshHash: hash,
        revokedAt: null,
        usedAt: null,
        expiresAt: {
          gt: new Date(),
        },
      },
    });
  }

  async findUsedByHash(hash: string, tx?: Prisma.TransactionClient): Promise<Session | null> {
    const client = tx ?? this.prisma;
    return client.session.findFirst({
      where: {
        refreshHash: hash,
        usedAt: {
          not: null,
        },
        revokedAt: null,
      },
    });
  }

  async findByHash(hash: string, tx?: Prisma.TransactionClient): Promise<Session | null> {
    const client = tx ?? this.prisma;
    return client.session.findFirst({
      where: {
        refreshHash: hash,
      },
    });
  }

  async markUsed(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.session.update({
      where: { id },
      data: { usedAt: new Date() },
    });
  }

  async revokeFamily(familyId: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.session.updateMany({
      where: {
        familyId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }

  async revokeBySubject(subjectId: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.session.updateMany({
      where: {
        subjectId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });
  }

  async deleteExpired(now: Date = new Date()): Promise<number> {
    const result = await this.prisma.session.deleteMany({
      where: {
        expiresAt: {
          lt: now,
        },
      },
    });
    return result.count;
  }
}
