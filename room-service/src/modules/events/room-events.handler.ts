import { Injectable, Logger } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';

export const CONSUMED_EVENT_TYPES = ['subject.deleted'] as const;
export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

export class NonRetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableEventError';
  }
}

interface EventEnvelope<T> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id: string;
  payload: T;
}

interface SubjectDeletedPayload {
  subject_id: string;
  subject_type: 'guest' | 'user';
}

@Injectable()
export class RoomEventsHandler {
  private readonly logger = new Logger(RoomEventsHandler.name);

  constructor(
    private readonly validator: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly subjectPurge: SubjectPurgeService,
  ) {}

  async handleRaw(expectedType: ConsumedEventType, rawJson: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new NonRetryableEventError(`Invalid JSON in ${expectedType} message`);
    }

    const validation = this.validator.validate(expectedType, parsed);
    if (!validation.valid) {
      throw new NonRetryableEventError(
        `Contract validation failed for ${expectedType}: ${validation.reason}`,
      );
    }

    const envelope = parsed as EventEnvelope<unknown>;
    await this.dispatch(expectedType, envelope);
  }

  private async dispatch(
    expectedType: ConsumedEventType,
    envelope: EventEnvelope<unknown>,
  ): Promise<void> {
    if (expectedType !== 'subject.deleted') {
      throw new NonRetryableEventError(`Unsupported event type: ${expectedType}`);
    }

    const payload = envelope.payload as SubjectDeletedPayload;
    const res = await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      return this.subjectPurge.purgeSubjectInBatches(payload.subject_id, 100, tx);
    });

    if (res.executed) {
      this.logger.log(
        { event_id: envelope.event_id, subject_id: payload.subject_id, result: res.result },
        'Processed subject.deleted event',
      );
    }
  }
}
