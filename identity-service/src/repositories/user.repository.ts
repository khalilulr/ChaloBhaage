import { Injectable } from '@nestjs/common';
import { Prisma, User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class UserRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    data: {
      id: string;
      email?: string | null;
      emailVerified?: boolean;
      displayName: string;
      authProvider: string;
      providerSub?: string | null;
      passwordHash?: string | null;
      premium?: boolean;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const client = tx ?? this.prisma;
    return client.user.create({
      data: {
        id: data.id,
        email: data.email ? data.email.toLowerCase() : null,
        emailVerified: data.emailVerified ?? false,
        displayName: data.displayName,
        authProvider: data.authProvider,
        providerSub: data.providerSub ?? null,
        passwordHash: data.passwordHash ?? null,
        premium: data.premium ?? false,
      },
    });
  }

  async findByEmail(email: string, tx?: Prisma.TransactionClient): Promise<User | null> {
    const client = tx ?? this.prisma;
    return client.user.findFirst({
      where: {
        email: email.toLowerCase(),
        deletedAt: null,
      },
    });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<User | null> {
    const client = tx ?? this.prisma;
    return client.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
    });
  }

  async findByProviderSub(
    authProvider: string,
    providerSub: string,
    tx?: Prisma.TransactionClient,
  ): Promise<User | null> {
    const client = tx ?? this.prisma;
    return client.user.findFirst({
      where: {
        authProvider,
        providerSub,
        deletedAt: null,
      },
    });
  }

  async updatePremium(
    userId: string,
    premium: boolean,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id: userId },
      data: { premium },
    });
  }

  async findPublicProfilesByIds(
    ids: string[],
    tx?: Prisma.TransactionClient,
  ): Promise<
    Array<{
      id: string;
      displayName: string;
      avatarUrl: string | null;
      premium: boolean;
      consentAreaRanks: boolean;
    }>
  > {
    if (ids.length === 0) {
      return [];
    }
    const client = tx ?? this.prisma;
    return client.user.findMany({
      where: {
        id: { in: ids },
        deletedAt: null,
      },
      select: {
        id: true,
        displayName: true,
        avatarUrl: true,
        premium: true,
        consentAreaRanks: true,
      },
    });
  }

  async updateProfile(
    id: string,
    data: { displayName?: string; avatarUrl?: string | null; consentAreaRanks?: boolean },
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const client = tx ?? this.prisma;
    const updateData: Prisma.UserUpdateInput = {};
    if (data.displayName !== undefined) {
      updateData.displayName = data.displayName;
    }
    if (data.avatarUrl !== undefined) {
      updateData.avatarUrl = data.avatarUrl;
    }
    if (data.consentAreaRanks !== undefined) {
      updateData.consentAreaRanks = data.consentAreaRanks;
    }
    return client.user.update({
      where: { id },
      data: updateData,
    });
  }

  async softDelete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async anonymize(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id },
      data: {
        email: null,
        displayName: 'Deleted user',
        avatarUrl: null,
        consentAreaRanks: false,
        providerSub: null,
        passwordHash: null,
      },
    });
  }

  async findOverdueDeleted(cutoffDate: Date): Promise<User[]> {
    return this.prisma.user.findMany({
      where: {
        deletedAt: {
          not: null,
          lte: cutoffDate,
        },
        displayName: {
          not: 'Deleted user',
        },
      },
    });
  }
}
