import { Injectable } from '@nestjs/common';
import { PasswordResetToken, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PasswordResetTokenRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    data: {
      id: string;
      userId: string;
      tokenHash: string;
      expiresAt: Date;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<PasswordResetToken> {
    const client = tx ?? this.prisma;
    return client.passwordResetToken.create({
      data: {
        id: data.id,
        userId: data.userId,
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
      },
    });
  }

  async findByTokenHash(
    tokenHash: string,
    tx?: Prisma.TransactionClient,
  ): Promise<PasswordResetToken | null> {
    const client = tx ?? this.prisma;
    return client.passwordResetToken.findUnique({
      where: { tokenHash },
    });
  }

  async consumeValidToken(id: string, now: Date, tx?: Prisma.TransactionClient): Promise<boolean> {
    const client = tx ?? this.prisma;
    const result = await client.passwordResetToken.updateMany({
      where: {
        id,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });
    return result.count > 0;
  }

  async invalidateUnusedForUser(
    userId: string,
    now: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.passwordResetToken.updateMany({
      where: {
        userId,
        usedAt: null,
      },
      data: { usedAt: now },
    });
  }
}
