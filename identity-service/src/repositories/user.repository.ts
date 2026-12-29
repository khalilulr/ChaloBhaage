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
    data: {
      displayName?: string;
      avatarUrl?: string | null;
      heightCm?: number | null;
      heightUnit?: string | null;
      birthYear?: number | null;
      termsAcceptedAt?: Date | null;
      consentGpsProcessing?: boolean;
      consentAreaRanks?: boolean;
      consentMarketing?: boolean;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const client = tx ?? this.prisma;
    return client.user.update({
      where: { id },
      data: {
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(data.avatarUrl !== undefined ? { avatarUrl: data.avatarUrl } : {}),
        ...(data.heightCm !== undefined ? { heightCm: data.heightCm } : {}),
        ...(data.heightUnit !== undefined ? { heightUnit: data.heightUnit } : {}),
        ...(data.birthYear !== undefined ? { birthYear: data.birthYear } : {}),
        ...(data.termsAcceptedAt !== undefined ? { termsAcceptedAt: data.termsAcceptedAt } : {}),
        ...(data.consentGpsProcessing !== undefined
          ? { consentGpsProcessing: data.consentGpsProcessing }
          : {}),
        ...(data.consentAreaRanks !== undefined ? { consentAreaRanks: data.consentAreaRanks } : {}),
        ...(data.consentMarketing !== undefined ? { consentMarketing: data.consentMarketing } : {}),
      },
    });
  }

  async updatePasswordHash(
    id: string,
    passwordHash: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id },
      data: { passwordHash },
    });
  }

  async scheduleDeletion(
    id: string,
    scheduledFor: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const client = tx ?? this.prisma;
    return client.user.update({
      where: { id },
      data: { deletionScheduledFor: scheduledFor },
    });
  }

  async cancelDeletion(id: string, tx?: Prisma.TransactionClient): Promise<User> {
    const client = tx ?? this.prisma;
    return client.user.update({
      where: { id },
      data: { deletionScheduledFor: null },
    });
  }

  async softDelete(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id },
      data: { deletedAt: new Date(), deletionScheduledFor: null },
    });
  }

  async anonymize(id: string, tx?: Prisma.TransactionClient, now = new Date()): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id },
      data: {
        email: null,
        displayName: 'Deleted user',
        avatarUrl: null,
        providerSub: null,
        passwordHash: null,
        heightCm: null,
        heightUnit: null,
        birthYear: null,
        termsAcceptedAt: null,
        consentGpsProcessing: false,
        consentAreaRanks: false,
        consentMarketing: false,
        deletionScheduledFor: null,
        deletedAt: now,
      },
    });
  }

  async findOverdueDeleted(cutoffDate: Date, now = new Date()): Promise<User[]> {
    return this.prisma.user.findMany({
      where: {
        OR: [
          {
            deletionScheduledFor: {
              not: null,
              lte: now,
            },
          },
          {
            deletedAt: {
              not: null,
              lte: cutoffDate,
            },
          },
        ],
        displayName: {
          not: 'Deleted user',
        },
      },
    });
  }
}
