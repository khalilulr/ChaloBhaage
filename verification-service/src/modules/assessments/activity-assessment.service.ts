import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { RISK_CONFIG_PROVIDER, RiskConfigProvider } from '../../common/config/risk-config.provider';
import { generateAssessmentId } from '../../common/ids/generate-id';
import { MetricsService } from '../../common/metrics/metrics.service';
import { resolvePaceSPerKm, updateBaselineFromAssessment } from '../../domain/risk/baseline';
import { computeTrackFingerprint } from '../../domain/risk/geometry';
import { activitySummaryFromSubmittedPayload, RiskEngine } from '../../domain/risk/risk-engine';
import { ActivityType, TrackPoint } from '../../domain/risk/types';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from '../events/contract-validator.service';
import { OutboxRepository } from '../events/outbox.repository';
import { ProcessedEventsRepository } from '../events/processed-events.repository';
import { AssessmentRepository } from './assessment.repository';
import {
  TrackClientService,
  TrackFetchPermanentError,
  TrackFetchRetryableError,
} from './track-client.service';

export interface ActivitySubmittedEnvelope {
  event_id: string;
  type: 'activity.submitted';
  version: number;
  occurred_at: string;
  producer: string;
  trace_id?: string;
  payload: Record<string, unknown>;
}

export class NonRetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableEventError';
  }
}

@Injectable()
export class ActivityAssessmentService {
  private readonly logger = new Logger(ActivityAssessmentService.name);
  private readonly riskEngine = new RiskEngine();

  constructor(
    private readonly config: AppConfig,
    @Inject(RISK_CONFIG_PROVIDER) private readonly riskConfigProvider: RiskConfigProvider,
    private readonly assessmentRepo: AssessmentRepository,
    private readonly processedRepo: ProcessedEventsRepository,
    private readonly outboxRepo: OutboxRepository,
    private readonly trackClient: TrackClientService,
    private readonly contracts: ContractValidatorService,
    private readonly txHelper: TransactionHelper,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  async processSubmitted(envelope: ActivitySubmittedEnvelope, retryCount: number): Promise<void> {
    const activity = activitySummaryFromSubmittedPayload(envelope.payload);
    if (!activity.activity_id) {
      throw new NonRetryableEventError('activity.submitted missing activity_id');
    }

    const alreadyProcessed = await this.processedRepo.exists(envelope.event_id);
    const existingAssessment = await this.assessmentRepo.findByActivityId(activity.activity_id);

    if (alreadyProcessed || existingAssessment) {
      await this.handleRedelivery(envelope, activity.activity_id, existingAssessment);
      return;
    }

    let track: TrackPoint[] | null = null;
    let trackFetchFailed = false;

    if (activity.track_available && activity.activity_type !== 'treadmill') {
      try {
        track = await this.trackClient.fetchTrack(activity.activity_id);
      } catch (err) {
        if (
          err instanceof TrackFetchRetryableError &&
          retryCount < this.config.trackFetchMaxAttempts
        ) {
          throw err;
        }
        if (err instanceof TrackFetchRetryableError || err instanceof TrackFetchPermanentError) {
          this.logger.warn(
            {
              activity_id: activity.activity_id,
              retry_count: retryCount,
              err: err.message,
            },
            'Track unavailable after retries or permanent error; falling back to ANALYSIS_UNAVAILABLE',
          );
          track = null;
          trackFetchFailed = true;
        } else {
          throw err;
        }
      }
    }

    const riskConfig = this.riskConfigProvider.getConfig();
    const fingerprint =
      track && !trackFetchFailed && activity.activity_type !== 'treadmill' && track.length >= 2
        ? (computeTrackFingerprint(
            track,
            riskConfig.detector_params.fingerprint_grid_m,
            riskConfig.detector_params.fingerprint_sample_points,
            riskConfig.detector_params.fingerprint_dp_tolerance_m,
          )?.hash ?? null)
        : null;

    const startedAt = new Date(activity.started_at);
    const endedAt = new Date(activity.ended_at);
    if (Number.isNaN(startedAt.getTime()) || Number.isNaN(endedAt.getTime())) {
      throw new NonRetryableEventError('Invalid started_at or ended_at timestamp');
    }

    const riskCtx = await this.assessmentRepo.loadRiskContext({
      ownerId: activity.owner_id,
      activityId: activity.activity_id,
      activityType: activity.activity_type,
      startedAt,
      trackFingerprint: fingerprint,
    });

    const startNs = process.hrtime.bigint();
    const result = this.riskEngine.evaluate(
      {
        activity,
        track,
        trackFetchFailed,
        baseline: riskCtx.baseline,
        recentAssessments: riskCtx.recentAssessments,
        matchingTrackFingerprints: riskCtx.matchingTrackFingerprints,
        totalUserActivities: riskCtx.totalUserActivities,
        fourWeekAvgWeeklyKm: riskCtx.fourWeekAvgWeeklyKm,
        currentWeekPriorKm: riskCtx.currentWeekPriorKm,
        sameDayTreadmillDistanceM: riskCtx.sameDayTreadmillDistanceM,
      },
      riskConfig,
    );
    const elapsedS = Number(process.hrtime.bigint() - startNs) / 1e9;

    this.metrics?.assessmentsTotal.inc({ verdict: result.verdict, risk_level: result.risk_level });
    this.metrics?.analysisDurationSeconds.observe(
      { activity_type: activity.activity_type },
      elapsedS,
    );

    const avgPace = resolvePaceSPerKm(activity);
    const nextBaseline =
      result.verdict === 'verified'
        ? updateBaselineFromAssessment(
            riskCtx.baseline,
            {
              activity_type: activity.activity_type,
              distance_m: Math.round(activity.distance_m),
              duration_s: Math.round(activity.duration_s),
              avg_pace_s_per_km: avgPace,
              splits: activity.splits,
              verdict_outcome: 'verified',
            },
            riskCtx.recent28DaysVerifiedDistancesM,
            riskConfig,
          )
        : null;

    const { topic, eventId, outboxEnvelope } = this.buildVerdictEvent({
      activity,
      result,
      avgPace,
      traceId: envelope.trace_id ?? '',
    });

    const validation = this.contracts.validate(topic, outboxEnvelope);
    if (!validation.valid) {
      throw new NonRetryableEventError(`Invalid outgoing ${topic} event: ${validation.reason}`);
    }

    try {
      await this.processedRepo.runOnce(envelope.event_id, async (tx) => {
        const raced = await this.assessmentRepo.findByActivityId(activity.activity_id, tx);
        if (raced) {
          await this.requeueExistingVerdict(raced.activityId, raced.verdict, tx);
          return;
        }
        await this.assessmentRepo.saveAssessmentWithBaselineAndOutbox(
          {
            assessmentId: generateAssessmentId(),
            activityId: activity.activity_id,
            ownerId: activity.owner_id,
            ownerType: activity.owner_type,
            activityType: activity.activity_type as ActivityType,
            startedAt,
            endedAt,
            distanceM: activity.distance_m,
            durationS: activity.duration_s,
            avgPaceSPerKm: avgPace,
            roomId: activity.room_id ?? null,
            result,
            nextBaseline,
            outboxId: eventId,
            outboxTopic: topic,
            outboxPayload: outboxEnvelope,
          },
          tx,
        );
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.assessmentRepo.findByActivityId(activity.activity_id);
        await this.handleRedelivery(envelope, activity.activity_id, winner);
        return;
      }
      throw err;
    }
  }

  private async handleRedelivery(
    envelope: ActivitySubmittedEnvelope,
    activityId: string,
    existing: Awaited<ReturnType<AssessmentRepository['findByActivityId']>>,
  ): Promise<void> {
    await this.txHelper.runInTransaction(async (tx) => {
      await this.processedRepo.markProcessed(envelope.event_id, tx);
      const assessment = existing ?? (await this.assessmentRepo.findByActivityId(activityId, tx));
      if (!assessment) {
        return;
      }
      await this.requeueExistingVerdict(assessment.activityId, assessment.verdict, tx);
    });
  }

  private async requeueExistingVerdict(
    activityId: string,
    verdict: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const verdictEventId = `ev_${activityId}_${verdict}`;
    await this.outboxRepo.requeueById(verdictEventId, tx);
  }

  private buildVerdictEvent(params: {
    activity: ReturnType<typeof activitySummaryFromSubmittedPayload>;
    result: ReturnType<RiskEngine['evaluate']>;
    avgPace: number | null;
    traceId: string;
  }): { topic: string; eventId: string; outboxEnvelope: Record<string, unknown> } {
    const { activity, result, avgPace, traceId } = params;
    const topic = result.verdict === 'verified' ? 'activity.verified' : 'activity.flagged';
    const eventId = `ev_${activity.activity_id}_${result.verdict}`;
    const distanceM = Math.max(0, activity.distance_m);
    const durationS = Math.max(0, Math.round(activity.duration_s));
    const paceNumber = avgPace !== null && avgPace >= 0 ? avgPace : 0;

    if (result.verdict === 'verified') {
      const splitsArray = (activity.splits ?? []).map((s) => Math.max(0, Math.round(s.seconds)));
      const bestKmS = splitsArray.length > 0 ? Math.min(...splitsArray) : null;
      return {
        topic,
        eventId,
        outboxEnvelope: {
          event_id: eventId,
          type: 'activity.verified',
          version: 1,
          occurred_at: new Date().toISOString(),
          producer: 'verification-service',
          trace_id: traceId,
          payload: {
            activity_id: activity.activity_id,
            owner_id: activity.owner_id,
            owner_type: activity.owner_type,
            type: activity.activity_type,
            started_at: activity.started_at,
            distance_m: distanceM,
            duration_s: durationS,
            avg_pace_s_per_km: paceNumber,
            best_km_s: bestKmS,
            splits: splitsArray,
            room_id: activity.room_id ?? null,
            risk_level: result.risk_level,
            config_version: result.config_version,
            source: 'auto',
          },
        },
      };
    }

    return {
      topic,
      eventId,
      outboxEnvelope: {
        event_id: eventId,
        type: 'activity.flagged',
        version: 1,
        occurred_at: new Date().toISOString(),
        producer: 'verification-service',
        trace_id: traceId,
        payload: {
          activity_id: activity.activity_id,
          owner_id: activity.owner_id,
          owner_type: activity.owner_type,
          type: activity.activity_type,
          started_at: activity.started_at,
          distance_m: distanceM,
          duration_s: durationS,
          avg_pace_s_per_km: paceNumber,
          risk_level: result.risk_level,
          config_version: result.config_version,
        },
      },
    };
  }
}
