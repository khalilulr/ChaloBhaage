import { Injectable } from '@nestjs/common';
import { ActivityOutcome, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { OutcomeRepository } from './outcome.repository.interface';

@Injectable()
export class PrismaOutcomeRepository implements OutcomeRepository {
  constructor(private readonly prisma: PrismaService) {}

  private client(tx?: Prisma.TransactionClient): Prisma.TransactionClient | PrismaService {
    return tx ?? this.prisma;
  }

  async upsertCoinsAwarded(
    activityId: string,
    coinsAwarded: number,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityOutcome> {
    const db = this.client(tx);
    return db.activityOutcome.upsert({
      where: { activity_id: activityId },
      create: { activity_id: activityId, coins_awarded: coinsAwarded },
      update: { coins_awarded: coinsAwarded },
    });
  }

  async upsertLevelOutcome(
    activityId: string,
    levelCleared: boolean,
    newLevel: number | null,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityOutcome> {
    const db = this.client(tx);
    return db.activityOutcome.upsert({
      where: { activity_id: activityId },
      create: {
        activity_id: activityId,
        level_cleared: levelCleared,
        new_level: newLevel,
      },
      update: {
        level_cleared: levelCleared,
        new_level: newLevel,
      },
    });
  }

  async findByActivityId(
    activityId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityOutcome | null> {
    const db = this.client(tx);
    return db.activityOutcome.findUnique({
      where: { activity_id: activityId },
    });
  }
}
