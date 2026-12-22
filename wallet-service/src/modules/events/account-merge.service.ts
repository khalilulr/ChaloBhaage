import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { buildLedgerIdempotencyKey } from '../../domain';
import { LedgerService } from '../ledger/ledger.service';
import { ContractValidatorService } from './contract-validator.service';

export interface AccountMergeInput {
  merge_id: string;
  guest_id: string;
  user_id: string;
  trace_id?: string;
}

export interface AccountMergeResult {
  merged: boolean;
  replayed: boolean;
  transferredAmount: number;
}

@Injectable()
export class AccountMergeService {
  private readonly logger = new Logger(AccountMergeService.name);

  constructor(
    private readonly ledgerService: LedgerService,
    private readonly contracts: ContractValidatorService,
  ) {}

  async mergeInTx(
    tx: Prisma.TransactionClient,
    input: AccountMergeInput,
  ): Promise<AccountMergeResult> {
    const { merge_id, guest_id, user_id, trace_id } = input;

    if (guest_id === user_id) {
      return { merged: false, replayed: true, transferredAmount: 0 };
    }

    const existingAlias = await tx.walletAlias.findUnique({ where: { guest_id } });
    if (existingAlias) {
      if (existingAlias.merge_id === merge_id && existingAlias.user_id === user_id) {
        return { merged: false, replayed: true, transferredAmount: 0 };
      }
      this.logger.warn(
        {
          guest_id,
          requested_user_id: user_id,
          existing_user_id: existingAlias.user_id,
          existing_merge_id: existingAlias.merge_id,
        },
        'Guest already merged into a wallet alias; ignoring duplicate/conflicting merge',
      );
      return { merged: false, replayed: true, transferredAmount: 0 };
    }

    // Lock balances rows in deterministic lexicographical order to prevent deadlocks with concurrent debits
    const orderedOwners = [guest_id, user_id].sort();
    for (const ownerId of orderedOwners) {
      await tx.$executeRaw`
        INSERT INTO "balances" ("owner_id", "balance", "updated_at")
        VALUES (${ownerId}, 0, now())
        ON CONFLICT ("owner_id") DO NOTHING
      `;
    }

    const lockedBalances = await tx.$queryRaw<Array<{ owner_id: string; balance: number }>>`
      SELECT "owner_id", "balance"
      FROM "balances"
      WHERE "owner_id" IN (${guest_id}, ${user_id})
      ORDER BY "owner_id" ASC
      FOR UPDATE
    `;

    const guestBalance = lockedBalances.find((b) => b.owner_id === guest_id)?.balance ?? 0;

    await tx.$executeRaw`
      INSERT INTO "wallet_aliases" ("guest_id", "user_id", "merge_id")
      VALUES (${guest_id}, ${user_id}, ${merge_id})
      ON CONFLICT ("guest_id") DO NOTHING
    `;

    if (guestBalance > 0) {
      await this.ledgerService.debitInTx(tx, {
        owner_id: guest_id,
        owner_type: 'guest',
        amount: guestBalance,
        reason: 'merge_transfer',
        ref_id: merge_id,
        idempotency_key: buildLedgerIdempotencyKey({ kind: 'merge_out', merge_id }),
        meta: { target_user_id: user_id },
        trace_id,
      });

      await this.ledgerService.creditInTx(tx, {
        owner_id: user_id,
        owner_type: 'user',
        amount: guestBalance,
        reason: 'merge_transfer',
        ref_id: merge_id,
        idempotency_key: buildLedgerIdempotencyKey({ kind: 'merge_in', merge_id }),
        meta: { source_guest_id: guest_id },
        trace_id,
      });
    }

    const guestHeldHolds = await tx.hold.findMany({
      where: { owner_id: guest_id, state: 'held' },
      select: {
        id: true,
        activity_id: true,
        activity_type: true,
        amount: true,
        ledger_id: true,
      },
    });

    await tx.$executeRaw`
      UPDATE "holds"
      SET "owner_id" = ${user_id}, "owner_type" = 'user'
      WHERE "owner_id" = ${guest_id} AND "state" = 'held'
    `;

    // Keep guest ledger auditable (mark guest held entry reversed on merge) while moving visible held entry to user
    for (const hold of guestHeldHolds) {
      if (!hold.ledger_id || hold.amount <= 0) {
        continue;
      }
      await this.ledgerService.reverseHeldEntryInTx(tx, {
        ledger_id: hold.ledger_id,
        resolution: 'merged_to_user',
      });
      const reason =
        hold.activity_type === 'walk'
          ? 'walk_verified'
          : hold.activity_type === 'treadmill'
            ? 'treadmill_verified'
            : 'run_verified';
      const userHeld = await this.ledgerService.createHeldEntryInTx(tx, {
        owner_id: user_id,
        owner_type: 'user',
        amount: hold.amount,
        reason,
        ref_id: hold.activity_id,
        idempotency_key: `act:${hold.activity_id}:merged:${merge_id}`,
        meta: { hold_id: hold.id, source_guest_id: guest_id },
        status_reason: 'activity_flagged',
      });
      await tx.hold.update({
        where: { id: hold.id },
        data: { ledger_id: userHeld.ledger_id },
      });
    }

    await this.mergeBaselines(tx, guest_id, user_id);
    await this.mergeTiers(tx, guest_id, user_id);
    await this.mergePurchases(tx, guest_id, user_id);

    const ackEventId = `ev_merge_ack_${merge_id}`;
    const ackEnvelope = {
      event_id: ackEventId,
      type: 'account.merge.acked',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'wallet-service',
      trace_id: trace_id ?? ackEventId,
      payload: {
        merge_id,
        service: 'wallet',
      },
    };

    const validAck = this.contracts.validate('account.merge.acked', ackEnvelope);
    if (!validAck.valid) {
      throw new Error(`Invalid outgoing account.merge.acked: ${validAck.reason}`);
    }

    await tx.$executeRaw`
      INSERT INTO "outbox" ("id", "topic", "payload")
      VALUES (${ackEventId}, ${'account.merge.acked'}, ${JSON.stringify(ackEnvelope)}::jsonb)
      ON CONFLICT ("id") DO NOTHING
    `;

    return {
      merged: true,
      replayed: false,
      transferredAmount: guestBalance,
    };
  }

  private async mergeBaselines(
    tx: Prisma.TransactionClient,
    guestId: string,
    userId: string,
  ): Promise<void> {
    const guestBaselines = await tx.paceBaseline.findMany({ where: { owner_id: guestId } });
    for (const gb of guestBaselines) {
      const ub = await tx.paceBaseline.findUnique({
        where: { owner_id_type: { owner_id: userId, type: gb.type } },
      });
      if (!ub) {
        await tx.paceBaseline.update({
          where: { owner_id_type: { owner_id: guestId, type: gb.type } },
          data: { owner_id: userId, updated_at: new Date() },
        });
      } else {
        const gRuns = gb.runs_count;
        const uRuns = ub.runs_count;
        const totalRuns = gRuns + uRuns;
        let combinedAvg = ub.avg_pace_s_per_km;
        if (totalRuns > 0 && gb.avg_pace_s_per_km !== null && ub.avg_pace_s_per_km !== null) {
          const avg =
            (Number(ub.avg_pace_s_per_km) * uRuns + Number(gb.avg_pace_s_per_km) * gRuns) /
            totalRuns;
          combinedAvg = new Prisma.Decimal(Math.round(avg * 100) / 100);
        } else if (ub.avg_pace_s_per_km === null && gb.avg_pace_s_per_km !== null) {
          combinedAvg = gb.avg_pace_s_per_km;
        }
        await tx.paceBaseline.update({
          where: { owner_id_type: { owner_id: userId, type: gb.type } },
          data: {
            runs_count: totalRuns,
            avg_pace_s_per_km: combinedAvg,
            updated_at: new Date(),
          },
        });
        await tx.paceBaseline.delete({
          where: { owner_id_type: { owner_id: guestId, type: gb.type } },
        });
      }
    }
  }

  private async mergeTiers(
    tx: Prisma.TransactionClient,
    guestId: string,
    userId: string,
  ): Promise<void> {
    const guestTiers = await tx.ownerTier.findMany({ where: { owner_id: guestId } });
    for (const gt of guestTiers) {
      const ut = await tx.ownerTier.findUnique({
        where: { owner_id_type: { owner_id: userId, type: gt.type } },
      });
      if (!ut) {
        await tx.ownerTier.update({
          where: { owner_id_type: { owner_id: guestId, type: gt.type } },
          data: { owner_id: userId, updated_at: new Date() },
        });
      } else {
        await tx.ownerTier.delete({
          where: { owner_id_type: { owner_id: guestId, type: gt.type } },
        });
      }
    }
  }

  private async mergePurchases(
    tx: Prisma.TransactionClient,
    guestId: string,
    userId: string,
  ): Promise<void> {
    const guestPurchases = await tx.purchase.findMany({
      where: { owner_id: guestId },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });

    if (guestPurchases.length === 0) {
      return;
    }

    const itemIds = Array.from(new Set(guestPurchases.map((p) => p.item_id)));
    const shopItems = await tx.shopItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, is_consumable: true, max_owned: true },
    });
    const itemMap = new Map(shopItems.map((i) => [i.id, i]));

    for (const gp of guestPurchases) {
      const item = itemMap.get(gp.item_id);
      const maxOwned =
        item !== undefined ? item.max_owned : gp.item_type === 'streak_freeze' ? null : 1;

      if (maxOwned !== null) {
        const userOwnedCount = await tx.purchase.count({
          where: { owner_id: userId, item_id: gp.item_id },
        });
        if (userOwnedCount >= maxOwned) {
          await tx.purchase.delete({ where: { id: gp.id } });
          continue;
        }
      }

      await tx.purchase.update({
        where: { id: gp.id },
        data: { owner_id: userId },
      });
    }

    // Also reassign any consumable usage audit records from guest to user
    await tx.consumableUsage.updateMany({
      where: { owner_id: guestId },
      data: { owner_id: userId },
    });
  }
}
