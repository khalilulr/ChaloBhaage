import { Injectable, Logger } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';

export const CONSUMED_EVENT_TYPES = ['subject.deleted'] as const;
export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

export interface EventEnvelope<TPayload = unknown> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id: string;
  payload: TPayload;
}

export class NonRetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableEventError';
  }
}

@Injectable()
export class SubscriptionEventsHandler {
  private readonly logger = new Logger(SubscriptionEventsHandler.name);

  constructor(
    private readonly contractValidator: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly subjectPurgeService: SubjectPurgeService,
  ) {}

  async handleRaw(eventType: ConsumedEventType, rawJson: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new NonRetryableEventError(`Invalid JSON payload for ${eventType}`);
    }

    const validation = this.contractValidator.validate(eventType, parsed);
    if (!validation.valid) {
      throw new NonRetryableEventError(
        `Contract validation failed for ${eventType}: ${validation.reason}`,
      );
    }

    const envelope = parsed as EventEnvelope<{
      subject_id: string;
      subject_type: 'guest' | 'user';
    }>;

    if (eventType === 'subject.deleted') {
      await this.handleSubjectDeleted(envelope);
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
      100,
    );
    this.logger.log(
      { subject_id: envelope.payload.subject_id, ...result },
      'Purged subject subscription data',
    );
    await this.processedEvents.markProcessed(envelope.event_id);
  }
}
