import { Inject, Injectable } from '@nestjs/common';
import { Appeal, Assessment, Review } from '@prisma/client';
import { RISK_CONFIG_PROVIDER, RiskConfigProvider } from '../../common/config/risk-config.provider';
import { AppException } from '../../common/errors/app.exception';
import { generateReviewId } from '../../common/ids/generate-id';
import { validateRequiredNote } from '../../common/validation/note.validator';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AssessmentRepository } from '../assessments/assessment.repository';
import { CountersService } from '../counters/counters.service';
import { ContractValidatorService } from '../events/contract-validator.service';
import { OutboxRepository } from '../events/outbox.repository';
import {
  assertValidContractEvent,
  buildAppealResolvedEnvelope,
  buildReviewVerifiedEnvelope,
} from '../events/verdict-events';

export type ReviewOutcome = 'cleared' | 'confirmed_suspicious' | 'need_info';

export interface DecideReviewResult {
  review: Review;
  assessment: Assessment;
  appeal: Appeal | null;
  publishedEventType: 'activity.verified' | 'appeal.resolved' | null;
}

@Injectable()
export class ReviewsService {
  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly assessmentRepo: AssessmentRepository,
    private readonly countersService: CountersService,
    private readonly outboxRepo: OutboxRepository,
    private readonly contracts: ContractValidatorService,
    @Inject(RISK_CONFIG_PROVIDER) private readonly riskConfigProvider: RiskConfigProvider,
  ) {}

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

      return {
        review,
        assessment: updatedAssessment,
        appeal: null,
        publishedEventType: null,
      };
    });
  }
}
