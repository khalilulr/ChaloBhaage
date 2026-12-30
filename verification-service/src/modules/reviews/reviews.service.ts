import { Inject, Injectable } from '@nestjs/common';
import { Appeal, Assessment, Prisma, Review } from '@prisma/client';
import { RISK_CONFIG_PROVIDER, RiskConfigProvider } from '../../common/config/risk-config.provider';
import { AppException } from '../../common/errors/app.exception';
import { generateReviewId } from '../../common/ids/generate-id';
import { decodeCreatedAtCursor, encodeCreatedAtCursor } from '../../common/pagination/cursor';
import { validateRequiredNote } from '../../common/validation/note.validator';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AssessmentRepository } from '../assessments/assessment.repository';
import { CountersService } from '../counters/counters.service';
import { ContractValidatorService } from '../events/contract-validator.service';
import { OutboxRepository } from '../events/outbox.repository';
import {
  assertValidContractEvent,
  buildAppealResolvedEnvelope,
  buildReviewRejectedEnvelope,
  buildReviewVerifiedEnvelope,
} from '../events/verdict-events';

export type ReviewOutcome = 'cleared' | 'confirmed_suspicious' | 'need_info';

export interface DecideReviewResult {
  review: Review;
  assessment: Assessment;
  appeal: Appeal | null;
  publishedEventType: 'activity.verified' | 'activity.rejected' | 'appeal.resolved' | null;
}

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly assessmentRepo: AssessmentRepository,
    private readonly countersService: CountersService,
    private readonly outboxRepo: OutboxRepository,
    private readonly contracts: ContractValidatorService,
    @Inject(RISK_CONFIG_PROVIDER) private readonly riskConfigProvider: RiskConfigProvider,
  ) {}

  async listReviews(params: {
    status?: 'open' | 'decided' | 'all';
    limit?: number;
    cursor?: string;
  }) {
    const status = params.status ?? 'open';
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));
    const decoded = params.cursor ? decodeCreatedAtCursor(params.cursor) : null;

    const whereConditions: Prisma.AssessmentWhereInput[] = [];
    if (status === 'all') {
      whereConditions.push({ reviewState: { in: ['open', 'decided'] } });
    } else {
      whereConditions.push({ reviewState: status });
    }
    if (decoded) {
      whereConditions.push({
        OR: [
          { createdAt: { gt: decoded.createdAt } },
          { createdAt: decoded.createdAt, id: { gt: decoded.id } },
        ],
      });
    }

    const rows = await this.prisma.assessment.findMany({
      where: { AND: whereConditions },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];

    return {
      items: pageRows.map((a) => ({
        assessment_id: a.id,
        activity_id: a.activityId,
        owner_id: a.ownerId,
        owner_type: a.ownerType,
        activity_type: a.activityType,
        started_at: a.startedAt.toISOString(),
        distance_m: a.distanceM,
        duration_s: a.durationS,
        avg_pace_s_per_km: a.avgPaceSPerKm,
        risk_score: Number(a.riskScore),
        risk_level: a.riskLevel,
        verdict: a.verdict,
        review_state: a.reviewState,
        final_outcome: a.finalOutcome,
        decided_at: a.decidedAt ? a.decidedAt.toISOString() : null,
        created_at: a.createdAt.toISOString(),
      })),
      next_cursor: hasMore && last ? encodeCreatedAtCursor(last.createdAt, last.id) : null,
      has_more: hasMore,
    };
  }

  async getReviewDetail(assessmentId: string) {
    const assessment = await this.prisma.assessment.findUnique({
      where: { id: assessmentId },
      include: { reviews: { orderBy: { createdAt: 'asc' } } },
    });
    if (!assessment) {
      throw AppException.notFound('Assessment');
    }

    const [last5, baseline, counter, appeal] = await Promise.all([
      this.prisma.assessment.findMany({
        where: { ownerId: assessment.ownerId, id: { not: assessment.id } },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: 5,
      }),
      this.prisma.userBaseline.findUnique({
        where: {
          userId_type: { userId: assessment.ownerId, type: assessment.activityType },
        },
      }),
      this.countersService.getLevelAccess(assessment.ownerId),
      this.prisma.appeal.findUnique({ where: { activityId: assessment.activityId } }),
    ]);

    return {
      assessment_id: assessment.id,
      activity_id: assessment.activityId,
      owner_id: assessment.ownerId,
      owner_type: assessment.ownerType,
      activity_type: assessment.activityType,
      started_at: assessment.startedAt.toISOString(),
      ended_at: assessment.endedAt.toISOString(),
      distance_m: assessment.distanceM,
      duration_s: assessment.durationS,
      avg_pace_s_per_km: assessment.avgPaceSPerKm,
      room_id: assessment.roomId,
      risk_score: Number(assessment.riskScore),
      risk_level: assessment.riskLevel,
      verdict: assessment.verdict,
      review_state: assessment.reviewState,
      final_outcome: assessment.finalOutcome,
      decided_at: assessment.decidedAt ? assessment.decidedAt.toISOString() : null,
      created_at: assessment.createdAt.toISOString(),
      signals: assessment.signals,
      analysis: assessment.analysis,
      config_version: assessment.configVersion,
      model_version: assessment.modelVersion,
      last_5_assessments: last5.map((a) => ({
        assessment_id: a.id,
        activity_id: a.activityId,
        activity_type: a.activityType,
        started_at: a.startedAt.toISOString(),
        distance_m: a.distanceM,
        duration_s: a.durationS,
        avg_pace_s_per_km: a.avgPaceSPerKm,
        risk_score: Number(a.riskScore),
        risk_level: a.riskLevel,
        verdict: a.verdict,
        final_outcome: a.finalOutcome,
      })),
      baseline: baseline
        ? {
            type: baseline.type,
            runs_count: baseline.runsCount,
            avg_pace_s_per_km: baseline.avgPaceSPerKm,
            best_5k_s: baseline.best5kS,
            weekly_km: baseline.weeklyKm !== null ? Number(baseline.weeklyKm) : null,
          }
        : null,
      counter,
      appeal: appeal
        ? {
            id: appeal.id,
            status: appeal.status,
            reason: appeal.reason,
            decided_by: appeal.decidedBy,
            decision_note: appeal.decisionNote,
            decided_at: appeal.decidedAt ? appeal.decidedAt.toISOString() : null,
            created_at: appeal.createdAt.toISOString(),
          }
        : null,
      reviews: assessment.reviews.map((r) => ({
        id: r.id,
        reviewer_id: r.reviewerId,
        outcome: r.outcome,
        note: r.note,
        created_at: r.createdAt.toISOString(),
      })),
    };
  }

  async decide(params: {
    assessmentId: string;
    reviewerId: string;
    outcome: ReviewOutcome;
    note: string;
    now?: Date;
    traceId?: string;
  }): Promise<DecideReviewResult> {
    if (
      params.outcome !== 'cleared' &&
      params.outcome !== 'confirmed_suspicious' &&
      params.outcome !== 'need_info'
    ) {
      throw AppException.validationFailed(`Invalid review outcome: ${String(params.outcome)}`);
    }

    const trimmedNote = validateRequiredNote(params.note);
    const now = params.now ?? new Date();
    const initial = await this.assessmentRepo.findById(params.assessmentId);
    if (!initial) {
      throw AppException.notFound('Assessment');
    }

    const riskConfig = this.riskConfigProvider.getConfig();

    return this.txHelper.runInTransaction(async (tx) => {
      // Serialize all decisions for the same owner via counter row lock first.
      await this.countersService.lockUserCounter(initial.ownerId, tx);

      const assessment = await this.assessmentRepo.findByIdForUpdate(params.assessmentId, tx);
      if (!assessment) {
        throw AppException.notFound('Assessment');
      }
      if (assessment.reviewState !== 'open') {
        throw AppException.alreadyDecided('Review');
      }

      const review = await tx.review.create({
        data: {
          id: generateReviewId(),
          assessmentId: assessment.id,
          reviewerId: params.reviewerId,
          outcome: params.outcome,
          note: trimmedNote,
          createdAt: now,
        },
      });

      if (params.outcome === 'need_info') {
        return {
          review,
          assessment,
          appeal: null,
          publishedEventType: null,
        };
      }

      if (params.outcome === 'cleared') {
        const updatedAssessment = await tx.assessment.update({
          where: { id: assessment.id },
          data: {
            reviewState: 'decided',
            finalOutcome: 'cleared',
            decidedAt: now,
          },
        });

        await this.assessmentRepo.applyClearedBaseline(updatedAssessment, riskConfig, tx);

        await tx.$queryRaw`
          SELECT "id" FROM "appeals"
          WHERE "activity_id" = ${assessment.activityId} AND "status" = 'open'
          FOR UPDATE
        `;
        const openAppeal = await tx.appeal.findFirst({
          where: { activityId: assessment.activityId, status: 'open' },
        });

        if (openAppeal) {
          const updatedAppeal = await tx.appeal.update({
            where: { id: openAppeal.id },
            data: {
              status: 'overturned',
              decidedBy: params.reviewerId,
              decisionNote: trimmedNote,
              decidedAt: now,
            },
          });

          const resolved = buildAppealResolvedEnvelope({
            appealId: updatedAppeal.id,
            activityId: updatedAppeal.activityId,
            userId: updatedAppeal.userId,
            outcome: 'overturned',
            occurredAt: now,
            traceId: params.traceId,
          });
          assertValidContractEvent(this.contracts, resolved.topic, resolved.envelope);
          await this.outboxRepo.insertIdempotent(
            { id: resolved.eventId, topic: resolved.topic, payload: resolved.envelope },
            tx,
          );

          return {
            review,
            assessment: updatedAssessment,
            appeal: updatedAppeal,
            publishedEventType: 'appeal.resolved',
          };
        }

        const verified = buildReviewVerifiedEnvelope({
          assessment: updatedAssessment,
          occurredAt: now,
          traceId: params.traceId,
        });
        assertValidContractEvent(this.contracts, verified.topic, verified.envelope);
        await this.outboxRepo.insertIdempotent(
          { id: verified.eventId, topic: verified.topic, payload: verified.envelope },
          tx,
        );

        return {
          review,
          assessment: updatedAssessment,
          appeal: null,
          publishedEventType: 'activity.verified',
        };
      }

      // confirmed_suspicious
      const updatedAssessment = await tx.assessment.update({
        where: { id: assessment.id },
        data: {
          reviewState: 'decided',
          finalOutcome: 'confirmed_suspicious',
          decidedAt: now,
        },
      });

      if (updatedAssessment.ownerType === 'user') {
        await this.countersService.recordConfirmedSuspicious(
          {
            userId: updatedAssessment.ownerId,
            actorId: params.reviewerId,
            note: trimmedNote,
            now,
            traceId: params.traceId,
          },
          tx,
        );
      }

      const rejected = buildReviewRejectedEnvelope({
        assessment: updatedAssessment,
        reviewId: review.id,
        occurredAt: now,
        traceId: params.traceId,
      });
      assertValidContractEvent(this.contracts, rejected.topic, rejected.envelope);
      await this.outboxRepo.insertIdempotent(
        { id: rejected.eventId, topic: rejected.topic, payload: rejected.envelope },
        tx,
      );

      return {
        review,
        assessment: updatedAssessment,
        appeal: null,
        publishedEventType: 'activity.rejected',
      };
    });
  }
}
