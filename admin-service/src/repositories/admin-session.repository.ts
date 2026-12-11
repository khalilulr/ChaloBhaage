import { Injectable } from '@nestjs/common';
import { AdminSession, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AdminSessionRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async create(
    data: {
      id: string;
      adminId: string;
      familyId: string;
      refreshHash: string;
      expiresAt: Date;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<AdminSession> {
    return this.client(tx).adminSession.create({
      data: {
        id: data.id,
        admin_id: data.adminId,
        family_id: data.familyId,
        refresh_hash: data.refreshHash,
        expires_at: data.expiresAt,
      },
    });
  }

  async findValidByHash(hash: string, tx?: Prisma.TransactionClient): Promise<AdminSession | null> {
    return this.client(tx).adminSession.findFirst({
      where: {
        refresh_hash: hash,
        revoked_at: null,
        used_at: null,
        expires_at: { gt: new Date() },
      },
    });
  }

  async findUsedByHash(hash: string, tx?: Prisma.TransactionClient): Promise<AdminSession | null> {
    return this.client(tx).adminSession.findFirst({
      where: {
        refresh_hash: hash,
        used_at: { not: null },
      },
    });
  }

  async findByHash(hash: string, tx?: Prisma.TransactionClient): Promise<AdminSession | null> {
    return this.client(tx).adminSession.findFirst({
      where: { refresh_hash: hash },
    });
  }

  async markUsedIfUnused(id: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    const result = await this.client(tx).adminSession.updateMany({
      where: {
        id,
        used_at: null,
        revoked_at: null,
      },
      data: { used_at: new Date() },
    });
    return result.count === 1;
  }

  async revokeFamily(familyId: string, tx?: Prisma.TransactionClient): Promise<number> {
    const result = await this.client(tx).adminSession.updateMany({
      where: {
        family_id: familyId,
        revoked_at: null,
      },
      data: { revoked_at: new Date() },
    });
    return result.count;
  }

  async revokeByAdminId(adminId: string, tx?: Prisma.TransactionClient): Promise<number> {
    const result = await this.client(tx).adminSession.updateMany({
      where: {
        admin_id: adminId,
        revoked_at: null,
      },
      data: { revoked_at: new Date() },
    });
    return result.count;
  }
}
