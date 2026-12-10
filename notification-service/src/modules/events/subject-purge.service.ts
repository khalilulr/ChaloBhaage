import { Injectable } from '@nestjs/common';
import { TransactionHelper } from '../../prisma/transaction.helper';

export interface SubjectPurgeResult {
  tokensDeleted: number;
  notificationsDeleted: number;
  prefsDeleted: number;
  batches: number;
}

@Injectable()
export class SubjectPurgeService {
  constructor(private readonly txHelper: TransactionHelper) {}

  /**
   * Purges device_tokens, notifications, and notification_prefs for `subjectId` in bounded batches.
   * Idempotent and safe to repeat.
   */
  async purgeSubjectInBatches(subjectId: string, batchSize: number): Promise<SubjectPurgeResult> {
    const limit = Math.max(1, batchSize);
    let tokensDeleted = 0;
    let notificationsDeleted = 0;
    let batches = 0;

    while (true) {
      const deleted = await this.txHelper.runInTransaction(async (tx) => {
        return tx.$executeRaw`
          DELETE FROM "device_tokens"
          WHERE "id" IN (
            SELECT "id" FROM "device_tokens"
            WHERE "subject_id" = ${subjectId}
            LIMIT ${limit}
          )
        `;
      });
      const count = Number(deleted);
      if (count > 0) {
        batches += 1;
        tokensDeleted += count;
      }
      if (count < limit) {
        break;
      }
    }

    while (true) {
      const deleted = await this.txHelper.runInTransaction(async (tx) => {
        return tx.$executeRaw`
          DELETE FROM "notifications"
          WHERE "id" IN (
            SELECT "id" FROM "notifications"
            WHERE "subject_id" = ${subjectId}
            LIMIT ${limit}
          )
        `;
      });
      const count = Number(deleted);
      if (count > 0) {
        batches += 1;
        notificationsDeleted += count;
      }
      if (count < limit) {
        break;
      }
    }

    const prefsRes = await this.txHelper.runInTransaction(async (tx) => {
      return tx.notificationPref.deleteMany({ where: { subject_id: subjectId } });
    });

    return {
      tokensDeleted,
      notificationsDeleted,
      prefsDeleted: prefsRes.count,
      batches,
    };
  }
}
