import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TransactionHelper } from '../../prisma/transaction.helper';

export interface SubjectPurgeResult {
  levelRecordsDeleted: number;
  skipsDeleted: number;
  ratingEventsDeleted: number;
  userBadgesDeleted: number;
  streakFreezeDaysDeleted: number;
  userActivityDaysDeleted: number;
}

@Injectable()
export class SubjectPurgeService {
  constructor(private readonly txHelper: TransactionHelper) {}

  async purgeSubjectInBatches(subjectId: string, batchSize: number): Promise<SubjectPurgeResult> {
    const limit = Math.max(1, batchSize);

    const levelRecordsDeleted = await this.deleteInBatches(
      limit,
      (tx) =>
        tx.$executeRaw`
        DELETE FROM "level_records"
        WHERE ("user_id", "level_number") IN (
          SELECT "user_id", "level_number" FROM "level_records"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
    );

    const skipsDeleted = await this.deleteInBatches(
      limit,
      (tx) =>
        tx.$executeRaw`
        DELETE FROM "skips"
        WHERE "id" IN (
          SELECT "id" FROM "skips"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
    );

    const ratingEventsDeleted = await this.deleteInBatches(
      limit,
      (tx) =>
        tx.$executeRaw`
        DELETE FROM "rating_events"
        WHERE "id" IN (
          SELECT "id" FROM "rating_events"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
    );

    const userBadgesDeleted = await this.deleteInBatches(
      limit,
      (tx) =>
        tx.$executeRaw`
        DELETE FROM "user_badges"
        WHERE ("user_id", "badge_id") IN (
          SELECT "user_id", "badge_id" FROM "user_badges"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
    );

    const streakFreezeDaysDeleted = await this.deleteInBatches(
      limit,
      (tx) =>
        tx.$executeRaw`
        DELETE FROM "streak_freeze_days"
        WHERE ("user_id", "day") IN (
          SELECT "user_id", "day" FROM "streak_freeze_days"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
    );

    const userActivityDaysDeleted = await this.deleteInBatches(
      limit,
      (tx) =>
        tx.$executeRaw`
        DELETE FROM "user_activity_days"
        WHERE ("user_id", "day") IN (
          SELECT "user_id", "day" FROM "user_activity_days"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
    );

    await this.txHelper.runInTransaction(async (tx) => {
      await tx.rating.deleteMany({ where: { user_id: subjectId } });
      await tx.userStats.deleteMany({ where: { user_id: subjectId } });
      await tx.streak.deleteMany({ where: { user_id: subjectId } });
      await tx.streakFreezeUse?.deleteMany?.({ where: { user_id: subjectId } });
      await tx.activityDaySource?.deleteMany?.({ where: { user_id: subjectId } });
      await tx.userLevel.deleteMany({ where: { user_id: subjectId } });
      await tx.premiumCache.deleteMany({ where: { user_id: subjectId } });
      await tx.levelsBlockCache.deleteMany({ where: { user_id: subjectId } });
      await tx.leaderboardRanking?.deleteMany?.({ where: { user_id: subjectId } });
      await tx.areaRankSnapshot?.deleteMany?.({ where: { user_id: subjectId } });
      await tx.userArea?.deleteMany?.({ where: { user_id: subjectId } });
    });

    return {
      levelRecordsDeleted,
      skipsDeleted,
      ratingEventsDeleted,
      userBadgesDeleted,
      streakFreezeDaysDeleted,
      userActivityDaysDeleted,
    };
  }

  private async deleteInBatches(
    limit: number,
    exec: (tx: Prisma.TransactionClient) => Promise<number | bigint>,
  ): Promise<number> {
    let total = 0;
    while (true) {
      const deleted = await this.txHelper.runInTransaction((tx) => exec(tx));
      const count = Number(deleted);
      total += count;
      if (count < limit) {
        return total;
      }
    }
  }
}
