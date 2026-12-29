import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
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
  'activity.deleted',
  'appeal.resolved',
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

    if (expectedEventType === 'activity.deleted') {
      await this.handleActivityDeleted(rawEnvelope as EventEnvelope<{ activity_id: string }>);
      return;
    }

    if (expectedEventType === 'appeal.resolved') {
      await this.handleAppealResolved(
        rawEnvelope as EventEnvelope<{ activity_id: string; outcome: 'overturned' | 'upheld' }>,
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

  private async disableCardsForActivity(activityId: string, reason: string): Promise<void> {
    if (!this.prisma) {
      return;
    }
    const activeCards = await this.prisma.share.findMany({
      where: { kind: 'run', ref_id: activityId, status: 'active' },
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
            'Failed deleting card image while disabling activity share cards',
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
      { activity_id: activityId, reason, disabled_count: res.count },
      'Disabled share cards for rejected/flagged activity',
    );
  }
}
