import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { generateEventId } from '../../common/ids/generate-id';
import { ContractValidatorService } from './contract-validator.service';

@Injectable()
export class AccountMergeService {
  constructor(private readonly contracts: ContractValidatorService) {}

  /**
   * Guests have no progression state, so account.merged is acknowledged once per merge_id.
   */
  async mergeInTx(
    tx: Prisma.TransactionClient,
    params: { merge_id: string; guest_id: string; user_id: string; trace_id: string },
    now = new Date(),
  ): Promise<boolean> {
    const inserted = await tx.$executeRaw`
      INSERT INTO "merge_acks" ("merge_id", "acked_at")
      VALUES (${params.merge_id}, ${now})
      ON CONFLICT ("merge_id") DO NOTHING
    `;
    if (Number(inserted) !== 1) {
      return false;
    }

    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type: 'account.merge.acked',
      version: 1,
      occurred_at: now.toISOString(),
      producer: 'progression-service',
      trace_id: params.trace_id,
      payload: {
        merge_id: params.merge_id,
        service: 'progression-service',
      },
    };

    const validation = this.contracts.validate('account.merge.acked', envelope);
    if (!validation.valid) {
      throw new Error(`Invalid outgoing account.merge.acked event: ${validation.reason}`);
    }

    await tx.outbox.create({
      data: {
        id: eventId,
        topic: 'account.merge.acked',
        payload: envelope as Prisma.InputJsonValue,
      },
    });
    return true;
  }
}
