import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TransactionHelper } from '../../prisma/transaction.helper';

export interface SubjectPurgeResult {
  resultsCleared: number;
  membersAnonymized: number;
  roomsCleared: number;
}

@Injectable()
export class SubjectPurgeService {
  constructor(private readonly txHelper: TransactionHelper) {}

  /**
   * Anonymizes personal data for `subjectId` across results, members, and rooms
   * in bounded batches. Safe to repeat (idempotent when 0 matching rows remain).
   */
  async purgeSubjectInBatches(
    subjectId: string,
    batchSize = 100,
    externalTx?: Prisma.TransactionClient,
  ): Promise<SubjectPurgeResult> {
    const limit = Math.max(1, batchSize);
    let resultsCleared = 0;
    let membersAnonymized = 0;
    let roomsCleared = 0;

    const runStep = async <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => {
      if (externalTx) {
        return fn(externalTx);
      }
      return this.txHelper.runInTransaction(fn);
    };

    // 1. Clear activity_id references in results before unlinking member subject_id
    while (true) {
      const updated = await runStep(
        (tx) =>
          tx.$executeRaw`
          UPDATE "results"
          SET "activity_id" = NULL
          WHERE ("room_id", "member_id") IN (
            SELECT r."room_id", r."member_id"
            FROM "results" r
            INNER JOIN "members" m ON m."id" = r."member_id"
            WHERE m."subject_id" = ${subjectId} AND r."activity_id" IS NOT NULL
            LIMIT ${limit}
          )
        `,
      );
      const count = Number(updated);
      resultsCleared += count;
      if (count < limit) {
        break;
      }
    }

    // 2. Replace member display names with 'Deleted user' and clear subject_id/premium
    while (true) {
      const updated = await runStep(
        (tx) =>
          tx.$executeRaw`
          UPDATE "members" m
          SET "name" = 'Deleted user',
              "subject_id" = '',
              "premium" = false,
              "left_at" = CASE
                WHEN rm."status" = 'lobby' AND m."left_at" IS NULL THEN now()
                ELSE m."left_at"
              END
          FROM "rooms" rm
          WHERE m."room_id" = rm."id"
            AND m."id" IN (
              SELECT "id" FROM "members"
              WHERE "subject_id" = ${subjectId}
              LIMIT ${limit}
            )
        `,
      );
      const count = Number(updated);
      membersAnonymized += count;
      if (count < limit) {
        break;
      }
    }

    // 3. Clear created_by in rooms in bounded batches
    while (true) {
      const updated = await runStep(
        (tx) =>
          tx.$executeRaw`
          UPDATE "rooms"
          SET "created_by" = ''
          WHERE "id" IN (
            SELECT "id" FROM "rooms"
            WHERE "created_by" = ${subjectId}
            LIMIT ${limit}
          )
        `,
      );
      const count = Number(updated);
      roomsCleared += count;
      if (count < limit) {
        break;
      }
    }

    // 4. Remove notice acceptances and idempotency keys for deleted subject
    await runStep(
      (tx) =>
        tx.$executeRaw`DELETE FROM "room_notice_acceptances" WHERE "subject_id" = ${subjectId}`,
    );
    await runStep(
      (tx) => tx.$executeRaw`DELETE FROM "room_idempotency_keys" WHERE "subject_id" = ${subjectId}`,
    );

    return { resultsCleared, membersAnonymized, roomsCleared };
  }
}
