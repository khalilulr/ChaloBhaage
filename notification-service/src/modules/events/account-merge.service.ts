import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ContractValidatorService } from './contract-validator.service';

export interface AccountMergeInput {
  merge_id: string;
  guest_id: string;
  user_id: string;
  trace_id?: string;
}

export interface AccountMergeResult {
  tokensMoved: number;
  prefsMigrated: boolean;
  ackEnqueued: boolean;
}

@Injectable()
export class AccountMergeService {
  constructor(private readonly contracts: ContractValidatorService) {}

  /**
   * Moves guest device tokens and notification preferences to user (user prefs win),
   * and writes an idempotent `account.merge.acked` row to `outbox`.
   * Replay-safe: subsequent calls change no tokens/prefs and produce no duplicate ack.
   */
  async mergeInTx(
    tx: Prisma.TransactionClient,
    input: AccountMergeInput,
  ): Promise<AccountMergeResult> {
    const { merge_id, guest_id, user_id, trace_id } = input;
    let tokensMoved = 0;
    let prefsMigrated = false;

    if (guest_id !== user_id) {
      const moved = await tx.$executeRaw`
        UPDATE "device_tokens"
        SET "subject_id" = ${user_id}, "updated_at" = now()
        WHERE "subject_id" = ${guest_id}
      `;
      tokensMoved = Number(moved);

      // User prefs win: insert guest pref only if user has no pref row yet, then delete guest pref.
      const copied = await tx.$executeRaw`
        INSERT INTO "notification_prefs" ("subject_id", "push_enabled", "updated_at")
        SELECT ${user_id}, "push_enabled", now()
        FROM "notification_prefs"
        WHERE "subject_id" = ${guest_id}
        ON CONFLICT ("subject_id") DO NOTHING
      `;
      prefsMigrated = Number(copied) === 1;

      await tx.$executeRaw`
        DELETE FROM "notification_prefs"
        WHERE "subject_id" = ${guest_id}
      `;
    }

    const ackEventId = `ev_merge_ack_${merge_id}`;
    const ackEnvelope = {
      event_id: ackEventId,
      type: 'account.merge.acked',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'notification-service',
      trace_id: trace_id ?? ackEventId,
      payload: {
        merge_id,
        service: 'notification',
      },
    };

    const validAck = this.contracts.validate('account.merge.acked', ackEnvelope);
    if (!validAck.valid) {
      throw new Error(`Invalid outgoing account.merge.acked: ${validAck.reason}`);
    }

    const outboxInserted = await tx.$executeRaw`
      INSERT INTO "outbox" ("id", "topic", "payload")
      VALUES (${ackEventId}, ${'account.merge.acked'}, ${JSON.stringify(ackEnvelope)}::jsonb)
      ON CONFLICT ("id") DO NOTHING
    `;

    return {
      tokensMoved,
      prefsMigrated,
      ackEnqueued: Number(outboxInserted) === 1,
    };
  }
}
