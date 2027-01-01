import { Inject, Injectable, Logger } from '@nestjs/common';
import { ActivityStatus } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import {
  ACTIVITY_REPOSITORY,
  ActivityRepository,
} from '../../repositories/activity.repository.interface';
import {
  OBJECT_CLEANUP_REPOSITORY,
  ObjectCleanupRepository,
} from '../../repositories/object-cleanup.repository.interface';
import {
  OUTBOX_REPOSITORY,
  OutboxRepository,
} from '../../repositories/outbox.repository.interface';
import {
  OUTCOME_REPOSITORY,
  OutcomeRepository,
} from '../../repositories/outcome.repository.interface';
import {
  PROCESSED_EVENTS_REPOSITORY,
  ProcessedEventsRepository,
} from '../../repositories/processed-events.repository.interface';
import { TRACK_STORAGE, TrackStorage } from '../tracks/track-storage.interface';
import { ContractValidatorService } from './contract-validator.service';

export class NonRetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableEventError';
  }
}

export class RetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableEventError';
  }
}

export const CONSUMED_EVENT_TYPES = [
  'activity.verified',
  'activity.flagged',
  'activity.rejected',
  'appeal.resolved',
  'account.merged',
  'subject.deleted',
  'coins.credited',
  'level.cleared',
] as const;

export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id?: string;
  payload: T;
}

@Injectable()
export class ActivityEventsHandler {
  private readonly logger = new Logger(ActivityEventsHandler.name);

  constructor(
    private readonly config: AppConfig,
    private readonly contracts: ContractValidatorService,
    @Inject(ACTIVITY_REPOSITORY) private readonly activityRepo: ActivityRepository,
    @Inject(OUTCOME_REPOSITORY) private readonly outcomeRepo: OutcomeRepository,
    @Inject(OUTBOX_REPOSITORY) private readonly outboxRepo: OutboxRepository,
    @Inject(PROCESSED_EVENTS_REPOSITORY)
    private readonly processedRepo: ProcessedEventsRepository,
    @Inject(OBJECT_CLEANUP_REPOSITORY) private readonly cleanupRepo: ObjectCleanupRepository,
    @Inject(TRACK_STORAGE) private readonly trackStorage: TrackStorage,
  ) {}

  async handleRaw(expectedEventType: ConsumedEventType, rawJson: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new NonRetryableEventError('INVALID_JSON: Malformed JSON event message.');
    }
    await this.handleEnvelope(expectedEventType, parsed);
  }

  async handleEnvelope(expectedEventType: ConsumedEventType, rawEnvelope: unknown): Promise<void> {
    const check = this.contracts.validate(expectedEventType, rawEnvelope);
    if (!check.valid) {
      throw new NonRetryableEventError(`SCHEMA_VALIDATION_FAILED: ${check.reason}`);
    }

    const envelope = rawEnvelope as EventEnvelope;

    switch (expectedEventType) {
      case 'activity.verified':
        await this.applyStatus(envelope as EventEnvelope<{ activity_id: string }>, 'verified');
        return;
      case 'activity.flagged':
        await this.applyStatus(envelope as EventEnvelope<{ activity_id: string }>, 'needs_review');
        return;
      case 'activity.rejected':
        await this.applyStatus(envelope as EventEnvelope<{ activity_id: string }>, 'rejected');
        return;
      case 'appeal.resolved':
        await this.handleAppealResolved(
          envelope as EventEnvelope<{
            appeal_id: string;
            activity_id: string;
            outcome: 'overturned' | 'upheld';
          }>,
        );
        return;
      case 'account.merged':
        await this.handleAccountMerged(
          envelope as EventEnvelope<{ merge_id: string; guest_id: string; user_id: string }>,
        );
        return;
      case 'subject.deleted':
        await this.handleSubjectDeleted(
          envelope as EventEnvelope<{ subject_id: string; subject_type?: string }>,
        );
        return;
      case 'coins.credited':
        await this.handleCoinsCredited(
          envelope as EventEnvelope<{ ref_id: string | null; amount: number; user_id: string }>,
        );
        return;
      case 'level.cleared':
        await this.handleLevelCleared(
          envelope as EventEnvelope<{ user_id: string; level: number; activity_id: string }>,
        );
        return;
    }
  }

  private async applyStatus(
    envelope: EventEnvelope<{ activity_id: string }>,
    nextStatus: ActivityStatus,
    allowAppealOverride = false,
  ): Promise<void> {
    const occurredAt = new Date(envelope.occurred_at);
    await this.processedRepo.runOnce(envelope.event_id, async (tx) => {
      const res = await this.activityRepo.applyStatusEvent(
        {
          activity_id: envelope.payload.activity_id,
          next_status: nextStatus,
          occurred_at: occurredAt,
          allow_appeal_override: allowAppealOverride,
        },
        tx,
      );

      if (!res.applied) {
        if (res.reason === 'not_found') {
          throw new RetryableEventError(
            `Activity ${envelope.payload.activity_id} not found yet for ${envelope.type}`,
          );
        }
        if (res.reason === 'conflict') {
          throw new RetryableEventError(
            `Concurrent status conflict updating ${envelope.payload.activity_id}`,
          );
        }
        this.logger.warn(
          {
            event_id: envelope.event_id,
            event_type: envelope.type,
            activity_id: envelope.payload.activity_id,
            reason: res.reason,
            current_status: res.status,
          },
          'Ignored stale or out-of-order activity status event',
        );
      }
    });
  }

  private async handleAppealResolved(
    envelope: EventEnvelope<{
      appeal_id: string;
      activity_id: string;
      outcome: 'overturned' | 'upheld';
    }>,
  ): Promise<void> {
    const isOverturned = envelope.payload.outcome === 'overturned';
    const nextStatus: ActivityStatus = isOverturned ? 'verified' : 'rejected';
    await this.applyStatus(envelope, nextStatus, isOverturned);
  }

  private async handleCoinsCredited(
    envelope: EventEnvelope<{ ref_id: string | null; amount: number; user_id: string }>,
  ): Promise<void> {
    await this.processedRepo.runOnce(envelope.event_id, async (tx) => {
      const refId = envelope.payload.ref_id;
      if (typeof refId !== 'string' || !refId.startsWith('a_')) {
        return;
      }
      const activity = await this.activityRepo.findById(refId, true, tx);
      if (!activity) {
        throw new RetryableEventError(`Activity ${refId} not found yet for coins.credited`);
      }
      await this.outcomeRepo.upsertCoinsAwarded(refId, envelope.payload.amount, tx);
    });
  }

  private async handleLevelCleared(
    envelope: EventEnvelope<{ user_id: string; level: number; activity_id: string }>,
  ): Promise<void> {
    await this.processedRepo.runOnce(envelope.event_id, async (tx) => {
      const activity = await this.activityRepo.findById(envelope.payload.activity_id, true, tx);
      if (!activity) {
        throw new RetryableEventError(
          `Activity ${envelope.payload.activity_id} not found yet for level.cleared`,
        );
      }
      await this.outcomeRepo.upsertLevelOutcome(
        envelope.payload.activity_id,
        true,
        envelope.payload.level,
        tx,
      );
    });
  }

  private async handleAccountMerged(
    envelope: EventEnvelope<{ merge_id: string; guest_id: string; user_id: string }>,
  ): Promise<void> {
    if (await this.processedRepo.exists(envelope.event_id)) {
      return;
    }

    const batchSize = this.config.mergeBatchSize;
    while (
      (await this.activityRepo.repointOwner(
        envelope.payload.guest_id,
        envelope.payload.user_id,
        batchSize,
      )) > 0
    ) {
      // Committed batch-by-batch so crash recovery resumes cleanly on remaining guest rows
    }

    const ackEventId = `ev_${envelope.payload.merge_id}_activity_ack`;
    const ackEnvelope = {
      event_id: ackEventId,
      type: 'account.merge.acked',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'activity-service',
      trace_id: envelope.trace_id ?? '',
      payload: {
        merge_id: envelope.payload.merge_id,
        service: 'activity',
      },
    };

    const validAck = this.contracts.validate('account.merge.acked', ackEnvelope);
    if (!validAck.valid) {
      throw new NonRetryableEventError(`Invalid outgoing account.merge.acked: ${validAck.reason}`);
    }

    await this.processedRepo.runOnce(envelope.event_id, async (tx) => {
      // Idempotent deterministic outbox insert ensures ack is published once per merge_id
      await tx.$executeRaw`
        INSERT INTO "outbox" ("id", "event_type", "routing_key", "payload")
        VALUES (
          ${ackEventId},
          ${'account.merge.acked'},
          ${'account.merge.acked'},
          ${JSON.stringify(ackEnvelope)}::jsonb
        )
        ON CONFLICT ("id") DO NOTHING
      `;
    });
  }

  private async handleSubjectDeleted(
    envelope: EventEnvelope<{ subject_id: string; subject_type?: string }>,
  ): Promise<void> {
    if (await this.processedRepo.exists(envelope.event_id)) {
      return;
    }

    const batchSize = this.config.mergeBatchSize;
    while (true) {
      const deletedRefs = await this.activityRepo.deleteByOwner(
        envelope.payload.subject_id,
        batchSize,
      );
      if (deletedRefs.length === 0) {
        break;
      }

      for (const ref of deletedRefs) {
        try {
          await this.trackStorage.delete(ref);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            { subject_id: envelope.payload.subject_id, track_ref: ref, err: msg },
            'Track delete failed during subject.deleted; recorded in object_cleanup',
          );
          await this.cleanupRepo.enqueue(ref, msg);
        }
      }
    }

    await this.processedRepo.markProcessed(envelope.event_id);
  }
}
