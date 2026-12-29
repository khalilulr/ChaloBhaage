import { Injectable } from '@nestjs/common';
import { Guest, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class GuestRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    data: { id: string; deviceId: string; expiresAt: Date },
    tx?: Prisma.TransactionClient,
  ): Promise<Guest> {
    const client = tx ?? this.prisma;
    return client.guest.create({
      data: {
        id: data.id,
        deviceId: data.deviceId,
        expiresAt: data.expiresAt,
        status: 'active',
      },
    });
  }

  async findActiveByDeviceId(
    deviceId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Guest | null> {
    const client = tx ?? this.prisma;
    return client.guest.findFirst({
      where: {
        deviceId,
        status: 'active',
        expiresAt: {
          gt: new Date(),
        },
      },
    });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Guest | null> {
    const client = tx ?? this.prisma;
    return client.guest.findUnique({
      where: { id },
    });
  }

  async markMerged(guestId: string, userId: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.guest.update({
      where: { id: guestId },
      data: {
        status: 'merged',
        mergedInto: userId,
      },
    });
  }

  async markMergedIfActive(
    guestId: string,
    userId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    const result = await client.guest.updateMany({
      where: { id: guestId, status: 'active' },
      data: {
        status: 'merged',
        mergedInto: userId,
      },
    });
    return result.count > 0;
  }

  async findExpiredActive(now: Date = new Date()): Promise<Guest[]> {
    return this.prisma.guest.findMany({
      where: {
        status: 'active',
        expiresAt: {
          lte: now,
        },
      },
    });
  }

  async markExpired(id: string, tx?: Prisma.TransactionClient): Promise<void> {
    const client = tx ?? this.prisma;
    await client.guest.update({
      where: { id },
      data: { status: 'expired' },
    });
  }
}
