import { Inject, Injectable } from '@nestjs/common';
import { Appeal, Assessment, Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { RISK_CONFIG_PROVIDER, RiskConfigProvider } from '../../common/config/risk-config.provider';
import { AppException } from '../../common/errors/app.exception';
import { generateAppealId } from '../../common/ids/generate-id';
import { validateRequiredNote } from '../../common/validation/note.validator';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { AssessmentRepository } from '../assessments/assessment.repository';
import { CountersService } from '../counters/counters.service';
import { ContractValidatorService } from '../events/contract-validator.service';
import { OutboxRepository } from '../events/outbox.repository';
import { assertValidContractEvent, buildAppealResolvedEnvelope } from '../events/verdict-events';

export type AppealDecisionOutcome = 'overturned' | 'upheld';

export interface DecideAppealResult {
  appeal: Appeal;
  assessment: Assessment;
}

@Injectable()
export class AppealsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    private readonly assessmentRepo: AssessmentRepository,
    private readonly countersService: CountersService,
    private readonly outboxRepo: OutboxRepository,
    private readonly contracts: ContractValidatorService,
    @Inject(RISK_CONFIG_PROVIDER) private readonly riskConfigProvider: RiskConfigProvider,
  ) {}

  async create(params: {
    activityId: string;
    actorId: string;
    actorType: 'guest' | 'user';
    reason: string;
    now?: Date;
  }): Promise<Appeal> {
    if (params.actorType !== 'user') {
      throw AppException.accountRequired();
    }

    const trimmedReason = typeof params.reason === 'string' ? params.reason.trim() : '';
    if (trimmedReason.length < 10 || trimmedReason.length > 1000) {
      throw AppException.validationFailed('Appeal reason must be between 10 and 1000 characters.');
    }

    const assessment = await this.assessmentRepo.findByActivityId(params.activityId);
    if (!assessment || assessment.ownerId !== params.actorId) {
      throw AppException.notFound('Activity');
    }

    if (assessment.verdict !== 'flagged' || assessment.finalOutcome === 'cleared') {
      throw AppException.notAppealable('Only flagged activities can be appealed.');
    }

    const now = params.now ?? new Date();
    const windowMs = this.config.appealWindowDays * 24 * 60 * 60 * 1000;
    if (now.getTime() - assessment.createdAt.getTime() > windowMs) {
      throw AppException.notAppealable(
        `Appeal window of ${this.config.appealWindowDays} days has expired.`,
      );
    }

    const existing = await this.prisma.appeal.findUnique({
      where: { activityId: params.activityId },
    });
    if (existing) {
      throw AppException.appealExists();
    }

    try {
      return await this.prisma.appeal.create({
        data: {
          id: generateAppealId(),
          activityId: params.activityId,
          assessmentId: assessment.id,
          userId: params.actorId,
          reason: trimmedReason,
          status: 'open',
          createdAt: now,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw AppException.appealExists();
      }
      throw err;
    }
  }

  async decide(params: {
    appealId: string;
    actorId: string;
    outcome: AppealDecisionOutcome;
    note: string;
    now?: Date;
    traceId?: string;
  }): Promise<DecideAppealResult> {
    if (params.outcome !== 'overturned' && params.outcome !== 'upheld') {
      throw AppException.validationFailed(`Invalid appeal outcome: ${String(params.outcome)}`);
    }

    const trimmedNote = validateRequiredNote(params.note);
    const now = params.now ?? new Date();
    const initialAppeal = await this.prisma.appeal.findUnique({
      where: { id: params.appealId },
    });
    if (!initialAppeal) {
      throw AppException.notFound('Appeal');
    }

    const riskConfig = this.riskConfigProvider.getConfig();

    return this.txHelper.runInTransaction(async (tx) => {
      // Serialize decisions per user via counter row lock first.
      await this.countersService.lockUserCounter(initialAppeal.userId, tx);

      await tx.$queryRaw`
        SELECT "id" FROM "appeals" WHERE "id" = ${params.appealId} FOR UPDATE
      `;
      const appeal = await tx.appeal.findUnique({ where: { id: params.appealId } });
      if (!appeal) {
        throw AppException.notFound('Appeal');
      }
      if (appeal.status !== 'open') {
        throw AppException.alreadyDecided('Appeal');
      }

      const assessment = await this.assessmentRepo.findByIdForUpdate(appeal.assessmentId, tx);
      if (!assessment) {
        throw AppException.notFound('Assessment');
      }

      const updatedAppeal = await tx.appeal.update({
        where: { id: appeal.id },
        data: {
          status: params.outcome,
          decidedBy: params.actorId,
          decisionNote: trimmedNote,
          decidedAt: now,
        },
      });

      const wasConfirmed = assessment.finalOutcome === 'confirmed_suspicious';
      const wasCleared = assessment.finalOutcome === 'cleared';
      let updatedAssessment = assessment;

      if (params.outcome === 'overturned') {
        updatedAssessment = await tx.assessment.update({
          where: { id: assessment.id },
          data: {
            reviewState: 'decided',
            finalOutcome: 'cleared',
            decidedAt: now,
          },
        });

        if (!wasCleared) {
          await this.assessmentRepo.applyClearedBaseline(updatedAssessment, riskConfig, tx);
        }

        if (wasConfirmed && updatedAssessment.ownerType === 'user') {
          await this.countersService.decrementOnOverturn(
            {
              userId: appeal.userId,
              actorId: params.actorId,
              note: trimmedNote,
              reason: 'appeal_overturned',
              now,
              traceId: params.traceId,
            },
            tx,
          );
        }
      } else {
        // upheld: treat as confirmed if not already
        if (!wasConfirmed) {
          updatedAssessment = await tx.assessment.update({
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
                userId: appeal.userId,
                actorId: params.actorId,
                note: trimmedNote,
                now,
                traceId: params.traceId,
              },
              tx,
            );
          }
        }
      }

      const resolved = buildAppealResolvedEnvelope({
        appealId: updatedAppeal.id,
        activityId: updatedAppeal.activityId,
        userId: updatedAppeal.userId,
        outcome: params.outcome,
        occurredAt: now,
        traceId: params.traceId,
      });
      assertValidContractEvent(this.contracts, resolved.topic, resolved.envelope);
      await this.outboxRepo.insertIdempotent(
        { id: resolved.eventId, topic: resolved.topic, payload: resolved.envelope },
        tx,
      );

      return {
        appeal: updatedAppeal,
        assessment: updatedAssessment,
      };
    });
  }
}
