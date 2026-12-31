import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { ActivityType, buildLedgerIdempotencyKey } from '../../domain';
import { HoldsService } from '../holds/holds.service';
import { LedgerService, OwnerType } from '../ledger/ledger.service';
import { AccountMergeService } from './account-merge.service';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';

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
  'activity.deleted',
  'appeal.resolved',
  'level.cleared',
  'rank.changed',
  'account.merged',
  'subject.deleted',
] as const;

export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id: string;
  payload: T;
}

@Injectable()
export class WalletEventsHandler {
  private readonly logger = new Logger(WalletEventsHandler.name);

  constructor(
    private readonly config: AppConfig,
    private readonly contracts: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly holdsService: HoldsService,
    private readonly ledgerService: LedgerService,
    private readonly accountMergeService: AccountMergeService,
    private readonly subjectPurgeService: SubjectPurgeService,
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
        await this.handleActivityVerified(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
            type: ActivityType;
            distance_m: number;
            duration_s: number;
            avg_pace_s_per_km: number;
          }>,
        );
        return;

      case 'activity.flagged':
        await this.handleActivityFlagged(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
            type: ActivityType;
            distance_m: number;
            duration_s: number;
            avg_pace_s_per_km: number;
          }>,
        );
        return;

      case 'activity.rejected':
        await this.handleActivityRejected(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
          }>,
        );
        return;

      case 'activity.deleted':
        await this.handleActivityDeleted(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
            type: ActivityType;
            previous_status: string;
            started_at: string;
            deleted_at: string;
          }>,
        );
        return;

      case 'appeal.resolved':
        await this.handleAppealResolved(
          envelope as EventEnvelope<{
            appeal_id: string;
            activity_id: string;
            user_id: string;
            outcome: 'overturned' | 'upheld';
          }>,
        );
        return;

      case 'level.cleared':
        await this.handleLevelCleared(
          envelope as EventEnvelope<{
            user_id: string;
            level: number;
            activity_id: string;
            coin_reward: number;
          }>,
        );
        return;

      case 'rank.changed':
        await this.handleRankChanged(
          envelope as EventEnvelope<{
            user_id: string;
            type: 'run' | 'walk';
            tier: string;
          }>,
        );
        return;

      case 'account.merged':
        await this.handleAccountMerged(
          envelope as EventEnvelope<{
            merge_id: string;
            guest_id: string;
            user_id: string;
          }>,
        );
        return;

      case 'subject.deleted':
        await this.handleSubjectDeleted(
          envelope as EventEnvelope<{
            subject_id: string;
            subject_type: 'guest' | 'user';
          }>,
        );
        return;
    }
  }

  private async handleActivityVerified(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      type: ActivityType;
      distance_m: number;
      duration_s: number;
      avg_pace_s_per_km: number;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.holdsService.handleActivityVerifiedInTx(tx, {
        activity_id: envelope.payload.activity_id,
        owner_id: envelope.payload.owner_id,
        owner_type: envelope.payload.owner_type,
        type: envelope.payload.type,
        distance_m: envelope.payload.distance_m,
        duration_s: envelope.payload.duration_s,
        avg_pace_s_per_km: envelope.payload.avg_pace_s_per_km,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleActivityFlagged(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      type: ActivityType;
      distance_m: number;
      duration_s: number;
      avg_pace_s_per_km: number;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.holdsService.handleActivityFlaggedInTx(tx, {
        activity_id: envelope.payload.activity_id,
        owner_id: envelope.payload.owner_id,
        owner_type: envelope.payload.owner_type,
        type: envelope.payload.type,
        distance_m: envelope.payload.distance_m,
        duration_s: envelope.payload.duration_s,
        avg_pace_s_per_km: envelope.payload.avg_pace_s_per_km,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleActivityRejected(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.holdsService.handleActivityRejectedInTx(tx, {
        activity_id: envelope.payload.activity_id,
        owner_id: envelope.payload.owner_id,
        owner_type: envelope.payload.owner_type,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleActivityDeleted(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      type: ActivityType;
      previous_status: string;
      started_at: string;
      deleted_at: string;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.holdsService.handleActivityDeletedInTx(tx, {
        activity_id: envelope.payload.activity_id,
        owner_id: envelope.payload.owner_id,
        owner_type: envelope.payload.owner_type,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleAppealResolved(
    envelope: EventEnvelope<{
      appeal_id: string;
      activity_id: string;
      user_id: string;
      outcome: 'overturned' | 'upheld';
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      const res = await this.holdsService.handleAppealResolvedInTx(tx, {
        activity_id: envelope.payload.activity_id,
        appeal_id: envelope.payload.appeal_id,
        user_id: envelope.payload.user_id,
        outcome: envelope.payload.outcome,
        trace_id: envelope.trace_id,
      });
      if (res.decision.action === 'defer_missing_hold') {
        throw new RetryableEventError(
          `Hold not created yet for activity ${envelope.payload.activity_id}; retrying appeal ${envelope.payload.appeal_id}`,
        );
      }
    });
  }

  private async handleLevelCleared(
    envelope: EventEnvelope<{
      user_id: string;
      level: number;
      activity_id: string;
      coin_reward: number;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      if (envelope.payload.coin_reward <= 0) {
        return;
      }
      const resolved = await this.holdsService.resolveOwner(tx, envelope.payload.user_id, 'user');
      await this.ledgerService.creditInTx(tx, {
        owner_id: resolved.owner_id,
        owner_type: 'user',
        amount: envelope.payload.coin_reward,
        reason: 'level_clear',
        ref_id: `level:${envelope.payload.level}`,
        idempotency_key: buildLedgerIdempotencyKey({
          kind: 'level_clear',
          user_id: resolved.owner_id,
          level: envelope.payload.level,
        }),
        meta: {
          activity_id: envelope.payload.activity_id,
          level: envelope.payload.level,
        },
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleRankChanged(
    envelope: EventEnvelope<{
      user_id: string;
      type: 'run' | 'walk';
      tier: string;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      const resolved = await this.holdsService.resolveOwner(tx, envelope.payload.user_id, 'user');
      await tx.ownerTier.upsert({
        where: { owner_id_type: { owner_id: resolved.owner_id, type: envelope.payload.type } },
        create: {
          owner_id: resolved.owner_id,
          type: envelope.payload.type,
          tier: envelope.payload.tier,
        },
        update: {
          tier: envelope.payload.tier,
          updated_at: new Date(),
        },
      });
    });
  }

  private async handleAccountMerged(
    envelope: EventEnvelope<{
      merge_id: string;
      guest_id: string;
      user_id: string;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.accountMergeService.mergeInTx(tx, {
        merge_id: envelope.payload.merge_id,
        guest_id: envelope.payload.guest_id,
        user_id: envelope.payload.user_id,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleSubjectDeleted(
    envelope: EventEnvelope<{
      subject_id: string;
      subject_type: 'guest' | 'user';
    }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    const result = await this.subjectPurgeService.purgeSubjectInBatches(
      envelope.payload.subject_id,
      this.config.mergeBatchSize,
    );
    this.logger.log(
      { subject_id: envelope.payload.subject_id, ...result },
      'Purged subject wallet data',
    );
    await this.processedEvents.markProcessed(envelope.event_id);
  }
}
