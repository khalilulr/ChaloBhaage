import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from './contract-validator.service';
import { OutboxRepository } from './outbox.repository';
import { ProcessedEventsRepository } from './processed-events.repository';

export interface AccountMergedEnvelope {
  event_id: string;
  type: 'account.merged';
  version: number;
  occurred_at: string;
  producer: string;
  trace_id?: string;
  payload: {
    merge_id: string;
    guest_id: string;
    user_id: string;
  };
}

export interface SubjectDeletedEnvelope {
  event_id: string;
  type: 'subject.deleted';
  version: number;
  occurred_at: string;
  producer: string;
  trace_id?: string;
  payload: {
    subject_id: string;
    subject_type: 'guest' | 'user';
  };
}

@Injectable()
export class SubjectLifecycleService {
  private readonly logger = new Logger(SubjectLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    private readonly processedRepo: ProcessedEventsRepository,
    private readonly outboxRepo: OutboxRepository,
    private readonly contracts: ContractValidatorService,
  ) {}

  async handleAccountMerged(envelope: AccountMergedEnvelope): Promise<void> {
    if (await this.processedRepo.exists(envelope.event_id)) {
      return;
    }

    const { merge_id: mergeId, guest_id: guestId, user_id: userId } = envelope.payload;
    const batchSize = this.config.mergeBatchSize;

    // 1. Repoint assessments in batches
    while (true) {
      const updated = await this.prisma.$executeRaw`
        UPDATE "assessments"
        SET "owner_id" = ${userId}, "owner_type" = 'user'
        WHERE "id" IN (
          SELECT "id" FROM "assessments"
          WHERE "owner_id" = ${guestId}
          LIMIT ${batchSize}
        )
      `;
      if (updated === 0) break;
    }

    // 2. Repoint appeals in batches (defensive)
    while (true) {
      const updated = await this.prisma.$executeRaw`
        UPDATE "appeals"
        SET "user_id" = ${userId}
        WHERE "id" IN (
          SELECT "id" FROM "appeals"
          WHERE "user_id" = ${guestId}
          LIMIT ${batchSize}
        )
      `;
      if (updated === 0) break;
    }

    // 3. Repoint user_baselines in batches; keep existing user baseline on type conflict
    while (true) {
      const guestBaselines = await this.prisma.userBaseline.findMany({
        where: { userId: guestId },
        take: batchSize,
      });
      if (guestBaselines.length === 0) break;

      await this.txHelper.runInTransaction(async (tx) => {
        for (const gb of guestBaselines) {
          const userBaseline = await tx.userBaseline.findUnique({
            where: { userId_type: { userId, type: gb.type } },
          });
          if (userBaseline) {
            await tx.userBaseline.delete({
              where: { userId_type: { userId: guestId, type: gb.type } },
            });
          } else {
            await tx.userBaseline.update({
              where: { userId_type: { userId: guestId, type: gb.type } },
              data: { userId },
            });
          }
        }
      });
    }

    const ackEventId = `ev_${mergeId}_verification_ack`;
    const ackEnvelope = {
      event_id: ackEventId,
      type: 'account.merge.acked',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'verification-service',
      trace_id: envelope.trace_id ?? '',
      payload: {
        merge_id: mergeId,
        service: 'verification',
      },
    };

    const valid = this.contracts.validate('account.merge.acked', ackEnvelope);
    if (!valid.valid) {
      throw AppException.validationFailed(`Invalid outgoing account.merge.acked: ${valid.reason}`);
    }

    await this.processedRepo.runOnce(envelope.event_id, async (tx) => {
      await this.outboxRepo.insertIdempotent(
        {
          id: ackEventId,
          topic: 'account.merge.acked',
          payload: ackEnvelope,
        },
        tx,
      );
    });

    this.logger.log({ merge_id: mergeId, guest_id: guestId, user_id: userId }, 'Merged subject');
  }

  async handleSubjectDeleted(envelope: SubjectDeletedEnvelope): Promise<void> {
    if (await this.processedRepo.exists(envelope.event_id)) {
      return;
    }

    const { subject_id: subjectId, subject_type: subjectType } = envelope.payload;
    const batchSize = this.config.mergeBatchSize;

    // Delete child rows first in batches to respect FKs cleanly
    while (true) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "reviews"
        WHERE "id" IN (
          SELECT r."id" FROM "reviews" r
          JOIN "assessments" a ON r."assessment_id" = a."id"
          WHERE a."owner_id" = ${subjectId}
          LIMIT ${batchSize}
        )
      `;
      if (deleted === 0) break;
    }

    while (true) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "appeals"
        WHERE "id" IN (
          SELECT ap."id" FROM "appeals" ap
          JOIN "assessments" a ON ap."assessment_id" = a."id"
          WHERE ap."user_id" = ${subjectId} OR a."owner_id" = ${subjectId}
          LIMIT ${batchSize}
        )
      `;
      if (deleted === 0) break;
    }

    while (true) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "assessments"
        WHERE "id" IN (
          SELECT "id" FROM "assessments"
          WHERE "owner_id" = ${subjectId}
          LIMIT ${batchSize}
        )
      `;
      if (deleted === 0) break;
    }

    while (true) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "user_baselines"
        WHERE ("user_id", "type") IN (
          SELECT "user_id", "type" FROM "user_baselines"
          WHERE "user_id" = ${subjectId}
          LIMIT ${batchSize}
        )
      `;
      if (deleted === 0) break;
    }

    while (true) {
      const deleted = await this.prisma.$executeRaw`
        DELETE FROM "levels_block_events"
        WHERE "id" IN (
          SELECT "id" FROM "levels_block_events"
          WHERE "user_id" = ${subjectId}
          LIMIT ${batchSize}
        )
      `;
      if (deleted === 0) break;
    }

    await this.prisma.suspicionCounter.deleteMany({ where: { userId: subjectId } });
    await this.processedRepo.markProcessed(envelope.event_id);

    this.logger.log({ subject_id: subjectId, subject_type: subjectType }, 'Purged deleted subject');
  }
}
