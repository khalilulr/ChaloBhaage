import { Assessment } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { ContractValidatorService } from './contract-validator.service';

export function buildAppealResolvedEnvelope(params: {
  appealId: string;
  activityId: string;
  userId: string;
  outcome: 'overturned' | 'upheld';
  occurredAt: Date;
  traceId?: string;
}): { eventId: string; topic: 'appeal.resolved'; envelope: Record<string, unknown> } {
  const eventId = `ev_${params.appealId}_resolved`;
  return {
    eventId,
    topic: 'appeal.resolved',
    envelope: {
      event_id: eventId,
      type: 'appeal.resolved',
      version: 1,
      occurred_at: params.occurredAt.toISOString(),
      producer: 'verification-service',
      trace_id: params.traceId ?? '',
      payload: {
        appeal_id: params.appealId,
        activity_id: params.activityId,
        user_id: params.userId,
        outcome: params.outcome,
      },
    },
  };
}

export function buildReviewVerifiedEnvelope(params: {
  assessment: Assessment;
  occurredAt: Date;
  traceId?: string;
}): { eventId: string; topic: 'activity.verified'; envelope: Record<string, unknown> } {
  const { assessment, occurredAt, traceId } = params;
  const eventId = `ev_${assessment.activityId}_verified`;
  const fallbackPace =
    assessment.distanceM > 0 && assessment.durationS > 0
      ? Math.round(assessment.durationS / (assessment.distanceM / 1000))
      : 0;
  const avgPace =
    assessment.avgPaceSPerKm !== null && assessment.avgPaceSPerKm >= 0
      ? assessment.avgPaceSPerKm
      : fallbackPace;

  return {
    eventId,
    topic: 'activity.verified',
    envelope: {
      event_id: eventId,
      type: 'activity.verified',
      version: 1,
      occurred_at: occurredAt.toISOString(),
      producer: 'verification-service',
      trace_id: traceId ?? '',
      payload: {
        activity_id: assessment.activityId,
        owner_id: assessment.ownerId,
        owner_type: assessment.ownerType,
        type: assessment.activityType,
        started_at: assessment.startedAt.toISOString(),
        distance_m: assessment.distanceM,
        duration_s: assessment.durationS,
        avg_pace_s_per_km: avgPace,
        best_km_s: null,
        splits: [],
        room_id: assessment.roomId,
        risk_level: assessment.riskLevel,
        config_version: assessment.configVersion,
        source: 'review',
      },
    },
  };
}

export function buildReviewRejectedEnvelope(params: {
  assessment: Assessment;
  reviewId: string;
  occurredAt: Date;
  traceId?: string;
}): { eventId: string; topic: 'activity.rejected'; envelope: Record<string, unknown> } {
  const { assessment, reviewId, occurredAt, traceId } = params;
  const eventId = `ev_${assessment.activityId}_rejected`;
  const fallbackPace =
    assessment.distanceM > 0 && assessment.durationS > 0
      ? Math.round(assessment.durationS / (assessment.distanceM / 1000))
      : 0;
  const avgPace =
    assessment.avgPaceSPerKm !== null && assessment.avgPaceSPerKm >= 0
      ? assessment.avgPaceSPerKm
      : fallbackPace;

  return {
    eventId,
    topic: 'activity.rejected',
    envelope: {
      event_id: eventId,
      type: 'activity.rejected',
      version: 1,
      occurred_at: occurredAt.toISOString(),
      producer: 'verification-service',
      trace_id: traceId ?? '',
      payload: {
        activity_id: assessment.activityId,
        owner_id: assessment.ownerId,
        owner_type: assessment.ownerType,
        type: assessment.activityType,
        started_at: assessment.startedAt.toISOString(),
        distance_m: assessment.distanceM,
        duration_s: assessment.durationS,
        avg_pace_s_per_km: avgPace,
        room_id: assessment.roomId,
        risk_level: assessment.riskLevel,
        config_version: assessment.configVersion,
        review_id: reviewId,
        source: 'review',
      },
    },
  };
}

export function assertValidContractEvent(
  contracts: ContractValidatorService,
  topic: string,
  envelope: unknown,
): void {
  const validation = contracts.validate(topic, envelope);
  if (!validation.valid) {
    throw AppException.validationFailed(`Invalid outgoing ${topic} event: ${validation.reason}`);
  }
}
