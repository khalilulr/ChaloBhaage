import { Injectable, Logger, Optional } from '@nestjs/common';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import {
  ActivityVerificationNextStatus,
  ResultVerificationService,
} from './result-verification.service';
import { SubjectPurgeService } from './subject-purge.service';

export const CONSUMED_EVENT_TYPES = [
  'subject.deleted',
  'activity.verified',
  'activity.flagged',
  'activity.rejected',
  'appeal.resolved',
  'activity.deleted',
] as const;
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

interface ActivityStatusEventPayload {
  activity_id: string;
  owner_id?: string;
  room_id?: string | null;
  distance_m?: number;
  duration_s?: number;
}

interface AppealResolvedEventPayload {
  appeal_id: string;
  activity_id: string;
  user_id: string;
  outcome: 'overturned' | 'upheld';
}

@Injectable()
export class RoomEventsHandler {
  private readonly logger = new Logger(RoomEventsHandler.name);

  constructor(
    private readonly validator: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly subjectPurge: SubjectPurgeService,
    @Optional() private readonly resultVerification?: ResultVerificationService,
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
    if (expectedType === 'subject.deleted') {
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
      return;
    }

    const occurredAt = new Date(envelope.occurred_at);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new NonRetryableEventError(`Invalid occurred_at in ${expectedType}`);
    }

    if (!this.resultVerification) {
      return;
    }

    let activityId: string;
    let ownerId: string | null = null;
    let roomId: string | null = null;
    let distanceM: number | undefined;
    let durationS: number | undefined;
    let nextStatus: ActivityVerificationNextStatus;

    switch (expectedType) {
      case 'activity.verified': {
        const p = envelope.payload as ActivityStatusEventPayload;
        activityId = p.activity_id;
        ownerId = p.owner_id ?? null;
        roomId = p.room_id ?? null;
        distanceM = typeof p.distance_m === 'number' ? p.distance_m : undefined;
        durationS = typeof p.duration_s === 'number' ? p.duration_s : undefined;
        nextStatus = 'verified';
        break;
      }
      case 'activity.flagged': {
        const p = envelope.payload as ActivityStatusEventPayload;
        activityId = p.activity_id;
        ownerId = p.owner_id ?? null;
        roomId = p.room_id ?? null;
        distanceM = typeof p.distance_m === 'number' ? p.distance_m : undefined;
        durationS = typeof p.duration_s === 'number' ? p.duration_s : undefined;
        nextStatus = 'needs_review';
        break;
      }
      case 'activity.rejected': {
        const p = envelope.payload as ActivityStatusEventPayload;
        activityId = p.activity_id;
        ownerId = p.owner_id ?? null;
        roomId = p.room_id ?? null;
        nextStatus = 'rejected';
        break;
      }
      case 'activity.deleted': {
        const p = envelope.payload as ActivityStatusEventPayload;
        activityId = p.activity_id;
        ownerId = p.owner_id ?? null;
        nextStatus = 'deleted';
        break;
      }
      case 'appeal.resolved': {
        const p = envelope.payload as AppealResolvedEventPayload;
        activityId = p.activity_id;
        ownerId = p.user_id ?? null;
        nextStatus = p.outcome === 'overturned' ? 'verified' : 'rejected';
        break;
      }
      default:
        throw new NonRetryableEventError(`Unsupported event type: ${String(expectedType)}`);
    }

    const res = await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      return this.resultVerification!.handleActivityOutcomeInTx(tx, {
        activityId,
        ownerId,
        roomId,
        nextStatus,
        occurredAt,
        distanceM,
        durationS,
        traceId: envelope.trace_id,
      });
    });

    if (res.executed && res.result?.wsBroadcast) {
      await this.resultVerification.publishWsBroadcast(res.result.wsBroadcast);
    }
  }
}
