import { Injectable } from '@nestjs/common';
import { TransactionHelper } from '../../prisma/transaction.helper';

export interface SubjectPurgeResult {
  purchasesDeleted: number;
  ledgerDeleted: number;
  holdsDeleted: number;
  ledgerBatches: number;
}

@Injectable()
export class SubjectPurgeService {
  constructor(private readonly txHelper: TransactionHelper) {}

  /**
   * Purges all wallet data belonging to `subjectId` in bounded batches.
   * Sets `SET LOCAL wallet.allow_purge = 'on'` inside each ledger purge batch transaction.
   * Safe to repeat (idempotent when remaining rows are 0).
   */
  async purgeSubjectInBatches(subjectId: string, batchSize: number): Promise<SubjectPurgeResult> {
    const limit = Math.max(1, batchSize);
    let purchasesDeleted = 0;
    let ledgerDeleted = 0;
    let holdsDeleted = 0;
    let ledgerBatches = 0;

    // 1. Delete purchases first due to FK purchases_ledger_id_fkey (ON DELETE NO ACTION)
    while (true) {
      const deleted = await this.txHelper.runInTransaction(async (tx) => {
        return tx.$executeRaw`
          DELETE FROM "purchases"
          WHERE "id" IN (
            SELECT "id" FROM "purchases"
            WHERE "owner_id" = ${subjectId}
            LIMIT ${limit}
          )
        `;
      });
      const count = Number(deleted);
      purchasesDeleted += count;
      if (count < limit) {
        break;
      }
    }

    // 2. Delete ledger_status_history and ledger rows in bounded batches using SET LOCAL wallet.allow_purge = 'on'
    while (true) {
      const deleted = await this.txHelper.runInTransaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL wallet.allow_purge = 'on'`);
        await tx.$executeRaw`
          DELETE FROM "ledger_status_history"
          WHERE "ledger_id" IN (
            SELECT "id" FROM "ledger"
            WHERE "owner_id" = ${subjectId}
          )
        `;
        return tx.$executeRaw`
          DELETE FROM "ledger"
          WHERE "id" IN (
            SELECT "id" FROM "ledger"
            WHERE "owner_id" = ${subjectId}
            LIMIT ${limit}
          )
        `;
      });
      const count = Number(deleted);
      if (count > 0) {
        ledgerBatches += 1;
        ledgerDeleted += count;
      }
      if (count < limit) {
        break;
      }
    }

    // 3. Delete holds in bounded batches
    while (true) {
      const deleted = await this.txHelper.runInTransaction(async (tx) => {
        return tx.$executeRaw`
          DELETE FROM "holds"
          WHERE "id" IN (
            SELECT "id" FROM "holds"
            WHERE "owner_id" = ${subjectId}
            LIMIT ${limit}
          )
        `;
      });
      const count = Number(deleted);
      holdsDeleted += count;
      if (count < limit) {
        break;
      }
    }

    // 4. Delete remaining per-owner state rows
    await this.txHelper.runInTransaction(async (tx) => {
      await tx.userEquipped.deleteMany({ where: { user_id: subjectId } });
      await tx.consumableUsage.deleteMany({ where: { owner_id: subjectId } });
      await tx.paceBaseline.deleteMany({ where: { owner_id: subjectId } });
      await tx.ownerTier.deleteMany({ where: { owner_id: subjectId } });
      await tx.balance.deleteMany({ where: { owner_id: subjectId } });
      await tx.walletAlias.deleteMany({
        where: { OR: [{ guest_id: subjectId }, { user_id: subjectId }] },
      });
    });

    return {
      purchasesDeleted,
      ledgerDeleted,
      holdsDeleted,
      ledgerBatches,
    };
  }
}
