import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { PrismaService } from '../../prisma/prisma.service';
import { CARD_STORAGE, CardStorage } from '../storage/card-storage.interface';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';

export class NonRetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableEventError';
  }
}

export const CONSUMED_EVENT_TYPES = [
  'subject.deleted',
  'activity.flagged',
  'activity.rejected',
  'activity.deleted',
  'appeal.resolved',
  'room.results_updated',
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
export class ShareEventsHandler {
  private readonly logger = new Logger(ShareEventsHandler.name);

  constructor(
    private readonly config: AppConfig,
    private readonly contracts: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly subjectPurgeService: SubjectPurgeService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() @Inject(CARD_STORAGE) private readonly cardStorage?: CardStorage,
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

    if (expectedEventType === 'subject.deleted') {
      await this.handleSubjectDeleted(
        rawEnvelope as EventEnvelope<{ subject_id: string; subject_type: 'guest' | 'user' }>,
      );
      return;
    }

    if (expectedEventType === 'activity.flagged') {
      await this.handleActivityFlagged(rawEnvelope as EventEnvelope<{ activity_id: string }>);
      return;
    }

    if (expectedEventType === 'activity.rejected') {
      await this.handleActivityRejected(
        rawEnvelope as EventEnvelope<{
          activity_id: string;
          owner_id: string;
          room_id: string | null;
        }>,
      );
      return;
    }

    if (expectedEventType === 'activity.deleted') {
      await this.handleActivityDeleted(rawEnvelope as EventEnvelope<{ activity_id: string }>);
      return;
    }

    if (expectedEventType === 'appeal.resolved') {
      await this.handleAppealResolved(
        rawEnvelope as EventEnvelope<{ activity_id: string; outcome: 'overturned' | 'upheld' }>,
      );
      return;
    }

    if (expectedEventType === 'room.results_updated') {
      await this.handleRoomResultsUpdated(
        rawEnvelope as EventEnvelope<{
          room_id: string;
          reason: string;
          affected_members: Array<{
            subject_id: string;
            disqualified: boolean;
            restored: boolean;
            previous_rank: number | null;
            new_rank: number | null;
          }>;
        }>,
      );
    }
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
      this.config.purgeBatchSize,
    );
    this.logger.log(
      { subject_id: envelope.payload.subject_id, ...result },
      'Purged subject share cards',
    );
    await this.processedEvents.markProcessed(envelope.event_id);
  }

  private async handleActivityFlagged(
    envelope: EventEnvelope<{ activity_id: string }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    await this.disableCardsForActivity(envelope.payload.activity_id, 'activity_flagged');
    await this.processedEvents.markProcessed(envelope.event_id);
  }

  private async handleActivityRejected(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      room_id: string | null;
    }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    await this.disableCardsForActivity(envelope.payload.activity_id, 'activity_rejected');
    if (envelope.payload.room_id) {
      await this.disableActiveCardsWhere(
        {
          kind: 'race',
          ref_id: envelope.payload.room_id,
          owner_id: envelope.payload.owner_id,
          status: 'active',
        },
        'activity_rejected',
        { room_id: envelope.payload.room_id, owner_id: envelope.payload.owner_id },
      );
    }
    await this.processedEvents.markProcessed(envelope.event_id);
  }

  private async handleActivityDeleted(
    envelope: EventEnvelope<{ activity_id: string }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    await this.disableCardsForActivity(envelope.payload.activity_id, 'activity_deleted');
    await this.processedEvents.markProcessed(envelope.event_id);
  }

  private async handleAppealResolved(
    envelope: EventEnvelope<{ activity_id: string; outcome: 'overturned' | 'upheld' }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    if (envelope.payload.outcome === 'upheld') {
      await this.disableCardsForActivity(envelope.payload.activity_id, 'appeal_upheld');
    }
    await this.processedEvents.markProcessed(envelope.event_id);
  }

  private async handleRoomResultsUpdated(
    envelope: EventEnvelope<{
      room_id: string;
      reason: string;
      affected_members: Array<{
        subject_id: string;
        disqualified: boolean;
        restored: boolean;
        previous_rank: number | null;
        new_rank: number | null;
      }>;
    }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    const disqOwners = envelope.payload.affected_members
      .filter((m) => m.disqualified)
      .map((m) => m.subject_id);
    const shiftedOwners = envelope.payload.affected_members
      .filter((m) => !m.disqualified && (m.restored || m.previous_rank !== m.new_rank))
      .map((m) => m.subject_id);

    if (disqOwners.length > 0) {
      await this.disableActiveCardsWhere(
        {
          kind: 'race',
          ref_id: envelope.payload.room_id,
          owner_id: { in: disqOwners },
          status: 'active',
        },
        'runner_disqualified',
        { room_id: envelope.payload.room_id, owner_ids: disqOwners },
      );
    }

    if (shiftedOwners.length > 0) {
      await this.disableActiveCardsWhere(
        {
          kind: 'race',
          ref_id: envelope.payload.room_id,
          owner_id: { in: shiftedOwners },
          status: 'active',
        },
        'race_positions_changed',
        { room_id: envelope.payload.room_id, owner_ids: shiftedOwners },
      );
    }

    await this.processedEvents.markProcessed(envelope.event_id);
  }

  private async disableCardsForActivity(activityId: string, reason: string): Promise<void> {
    await this.disableActiveCardsWhere(
      { kind: 'run', ref_id: activityId, status: 'active' },
      reason,
      { activity_id: activityId },
    );
  }

  private async disableActiveCardsWhere(
    where: Prisma.ShareWhereInput,
    reason: string,
    logContext: Record<string, unknown>,
  ): Promise<void> {
    if (!this.prisma) {
      return;
    }
    const activeCards = await this.prisma.share.findMany({
      where,
      select: { id: true, image_key: true },
    });

    if (activeCards.length === 0) {
      return;
    }

    if (this.cardStorage) {
      for (const card of activeCards) {
        await this.cardStorage.delete(card.image_key).catch((err) => {
          this.logger.warn(
            {
              share_id: card.id,
              image_key: card.image_key,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed deleting card image while disabling share cards',
          );
        });
      }
    }

    const now = new Date();
    const res = await this.prisma.share.updateMany({
      where: { id: { in: activeCards.map((c) => c.id) }, status: 'active' },
      data: { status: 'disabled', disabled_at: now, disabled_reason: reason },
    });

    this.logger.log(
      { ...logContext, reason, disabled_count: res.count },
      'Disabled invalidated share cards',
    );
  }
}
