import { Injectable } from '@nestjs/common';
import { TransactionHelper } from '../../prisma/transaction.helper';

export interface SubjectPurgeResult {
  receiptsDeleted: number;
  subscriptionsDeleted: number;
  idempotencyKeysDeleted: number;
  userPremiumDeleted: number;
}

@Injectable()
export class SubjectPurgeService {
  constructor(private readonly txHelper: TransactionHelper) {}

  /**
   * Purges all subscription data belonging to `subjectId` in bounded batches.
   * Safe to repeat (idempotent when remaining rows are 0).
   */
  async purgeSubjectInBatches(subjectId: string, batchSize = 100): Promise<SubjectPurgeResult> {
    const limit = Math.max(1, batchSize);
    let receiptsDeleted = 0;
    let subscriptionsDeleted = 0;
    let idempotencyKeysDeleted = 0;

    while (true) {
      const deleted = await this.txHelper.runInTransaction(
        (tx) => tx.$executeRaw`
        DELETE FROM "receipts"
        WHERE "id" IN (
          SELECT "id" FROM "receipts"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
      );
      const count = Number(deleted);
      receiptsDeleted += count;
      if (count < limit) {
        break;
      }
    }

    while (true) {
      const deleted = await this.txHelper.runInTransaction(
        (tx) => tx.$executeRaw`
        DELETE FROM "subscriptions"
        WHERE "id" IN (
          SELECT "id" FROM "subscriptions"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
      );
      const count = Number(deleted);
      subscriptionsDeleted += count;
      if (count < limit) {
        break;
      }
    }

    while (true) {
      const deleted = await this.txHelper.runInTransaction(
        (tx) => tx.$executeRaw`
        DELETE FROM "idempotency_keys"
        WHERE "idempotency_key" IN (
          SELECT "idempotency_key" FROM "idempotency_keys"
          WHERE "user_id" = ${subjectId}
          LIMIT ${limit}
        )
      `,
      );
      const count = Number(deleted);
      idempotencyKeysDeleted += count;
      if (count < limit) {
        break;
      }
    }

    const userPremiumDeleted = await this.txHelper.runInTransaction(async (tx) => {
      const res = await tx.userPremium.deleteMany({
        where: { user_id: subjectId },
      });
      return res.count;
    });

    return {
      receiptsDeleted,
      subscriptionsDeleted,
      idempotencyKeysDeleted,
      userPremiumDeleted,
    };
  }
}
