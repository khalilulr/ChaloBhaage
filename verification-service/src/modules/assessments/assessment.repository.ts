import { Injectable } from '@nestjs/common';
import { Assessment, Prisma, UserBaseline } from '@prisma/client';
import { RiskConfig } from '../../common/config/risk-config.types';
import { updateBaselineFromAssessment } from '../../domain/risk/baseline';
import {
  ActivityType,
  FingerprintMatch,
  OwnerType,
  RecentAssessmentSummary,
  RiskAssessmentResult,
  UserBaselineInput,
  Verdict,
} from '../../domain/risk/types';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxRepository } from '../events/outbox.repository';

export interface LoadedRiskContext {
  baseline: UserBaselineInput | null;
  recentAssessments: RecentAssessmentSummary[];
  matchingTrackFingerprints: FingerprintMatch[];
  totalUserActivities: number;
  fourWeekAvgWeeklyKm: number | null;
  currentWeekPriorKm: number;
  sameDayTreadmillDistanceM: number;
  recent28DaysVerifiedDistancesM: number[];
}

export interface SaveAssessmentTransactionInput {
  assessmentId: string;
  activityId: string;
  ownerId: string;
  ownerType: OwnerType;
  activityType: ActivityType;
  startedAt: Date;
  endedAt: Date;
  distanceM: number;
  durationS: number;
  avgPaceSPerKm: number | null;
  roomId: string | null;
  result: RiskAssessmentResult;
  nextBaseline: UserBaselineInput | null;
  outboxId: string;
  outboxTopic: string;
  outboxPayload: unknown;
}

@Injectable()
export class AssessmentRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxRepo: OutboxRepository,
  ) {}

  async findByActivityId(
    activityId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<Assessment | null> {
    const client = tx ?? this.prisma;
    return client.assessment.findUnique({ where: { activityId } });
  }

  async findById(id: string, tx?: Prisma.TransactionClient): Promise<Assessment | null> {
    const client = tx ?? this.prisma;
    return client.assessment.findUnique({ where: { id } });
  }

  async findByIdForUpdate(id: string, tx: Prisma.TransactionClient): Promise<Assessment | null> {
    await tx.$queryRaw`SELECT "id" FROM "assessments" WHERE "id" = ${id} FOR UPDATE`;
    return tx.assessment.findUnique({ where: { id } });
  }

  async applyClearedBaseline(
    assessment: Assessment,
    riskConfig: RiskConfig,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (assessment.ownerType !== 'user') {
      return;
    }

    const twentyEightDaysAgo = new Date(assessment.startedAt.getTime() - 28 * 24 * 60 * 60 * 1000);
    const [existingRow, recentRows] = await Promise.all([
      tx.userBaseline.findUnique({
        where: {
          userId_type: { userId: assessment.ownerId, type: assessment.activityType },
        },
      }),
      tx.assessment.findMany({
        where: {
          ownerId: assessment.ownerId,
          activityType: assessment.activityType,
          activityId: { not: assessment.activityId },
          startedAt: { gte: twentyEightDaysAgo, lte: assessment.startedAt },
          OR: [{ verdict: 'verified' }, { finalOutcome: 'cleared' }],
        },
        select: { distanceM: true },
      }),
    ]);

    const nextBaseline = updateBaselineFromAssessment(
      existingRow ? toBaselineInput(existingRow) : null,
      {
        activity_type: assessment.activityType as ActivityType,
        distance_m: assessment.distanceM,
        duration_s: assessment.durationS,
        avg_pace_s_per_km: assessment.avgPaceSPerKm,
        verdict_outcome: 'cleared',
      },
      recentRows.map((r) => r.distanceM),
      riskConfig,
    );

    await tx.userBaseline.upsert({
      where: {
        userId_type: { userId: assessment.ownerId, type: assessment.activityType },
      },
      create: {
        userId: assessment.ownerId,
        type: assessment.activityType,
        runsCount: nextBaseline.runs_count,
        avgPaceSPerKm: nextBaseline.avg_pace_s_per_km,
        best5kS: nextBaseline.best_5k_s,
        weeklyKm: nextBaseline.weekly_km,
      },
      update: {
        runsCount: nextBaseline.runs_count,
        avgPaceSPerKm: nextBaseline.avg_pace_s_per_km,
        best5kS: nextBaseline.best_5k_s,
        weeklyKm: nextBaseline.weekly_km,
        updatedAt: new Date(),
      },
    });
  }

  async loadRiskContext(
    params: {
      ownerId: string;
      activityId: string;
      activityType: ActivityType;
      startedAt: Date;
      trackFingerprint: string | null;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<LoadedRiskContext> {
    const client = tx ?? this.prisma;
    const { ownerId, activityId, activityType, startedAt, trackFingerprint } = params;

    const twentyEightDaysAgo = new Date(startedAt.getTime() - 28 * 24 * 60 * 60 * 1000);
    const dayOfWeek = startedAt.getUTCDay();
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    const weekStart = new Date(
      Date.UTC(
        startedAt.getUTCFullYear(),
        startedAt.getUTCMonth(),
        startedAt.getUTCDate() - daysSinceMonday,
        0,
        0,
        0,
        0,
      ),
    );
    const dayStart = new Date(
      Date.UTC(
        startedAt.getUTCFullYear(),
        startedAt.getUTCMonth(),
        startedAt.getUTCDate(),
        0,
        0,
        0,
        0,
      ),
    );
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const [
      baselineRow,
      recentRows,
      totalCount,
      fingerprintRows,
      recent28DaysAll,
      currentWeekRows,
      sameDayTreadmillRows,
    ] = await Promise.all([
      client.userBaseline.findUnique({
        where: { userId_type: { userId: ownerId, type: activityType } },
      }),
      client.assessment.findMany({
        where: { ownerId, activityId: { not: activityId } },
        orderBy: { startedAt: 'desc' },
        take: 200,
      }),
      client.assessment.count({
        where: { ownerId, activityId: { not: activityId } },
      }),
      trackFingerprint
        ? client.assessment.findMany({
            where: { trackFingerprint, activityId: { not: activityId } },
            select: { activityId: true, ownerId: true },
            take: 20,
          })
        : Promise.resolve([]),
      client.assessment.findMany({
        where: {
          ownerId,
          activityId: { not: activityId },
          startedAt: { gte: twentyEightDaysAgo, lte: startedAt },
          OR: [{ verdict: 'verified' }, { finalOutcome: 'cleared' }],
        },
        select: { activityType: true, distanceM: true },
      }),
      client.assessment.findMany({
        where: {
          ownerId,
          activityId: { not: activityId },
          startedAt: { gte: weekStart, lte: startedAt },
          NOT: { finalOutcome: 'confirmed_suspicious' },
        },
        select: { distanceM: true },
      }),
      client.assessment.findMany({
        where: {
          ownerId,
          activityId: { not: activityId },
          activityType: 'treadmill',
          startedAt: { gte: dayStart, lt: dayEnd },
          NOT: { finalOutcome: 'confirmed_suspicious' },
        },
        select: { distanceM: true },
      }),
    ]);

    const baseline = baselineRow ? toBaselineInput(baselineRow) : null;
    const recentAssessments: RecentAssessmentSummary[] = recentRows.map((r) => ({
      id: r.id,
      activity_id: r.activityId,
      owner_id: r.ownerId,
      activity_type: r.activityType as ActivityType,
      started_at: r.startedAt.toISOString(),
      ended_at: r.endedAt.toISOString(),
      distance_m: r.distanceM,
      duration_s: r.durationS,
      avg_pace_s_per_km: r.avgPaceSPerKm,
      track_fingerprint: r.trackFingerprint,
      final_outcome: r.finalOutcome as 'cleared' | 'confirmed_suspicious' | null,
      verdict: r.verdict as Verdict,
    }));

    const matchingTrackFingerprints: FingerprintMatch[] = fingerprintRows.map((r) => ({
      activity_id: r.activityId,
      owner_id: r.ownerId,
    }));

    const fourWeekTotalM = recent28DaysAll.reduce((sum, r) => sum + r.distanceM, 0);
    const fourWeekAvgWeeklyKm =
      recent28DaysAll.length > 0 ? Math.round((fourWeekTotalM / 1000 / 4) * 100) / 100 : null;

    const currentWeekPriorKm =
      Math.round((currentWeekRows.reduce((sum, r) => sum + r.distanceM, 0) / 1000) * 100) / 100;

    const sameDayTreadmillDistanceM = sameDayTreadmillRows.reduce((sum, r) => sum + r.distanceM, 0);

    const recent28DaysVerifiedDistancesM = recent28DaysAll
      .filter((r) => r.activityType === activityType)
      .map((r) => r.distanceM);

    return {
      baseline,
      recentAssessments,
      matchingTrackFingerprints,
      totalUserActivities: totalCount,
      fourWeekAvgWeeklyKm,
      currentWeekPriorKm,
      sameDayTreadmillDistanceM,
      recent28DaysVerifiedDistancesM,
    };
  }

  async saveAssessmentWithBaselineAndOutbox(
    input: SaveAssessmentTransactionInput,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.assessment.create({
      data: {
        id: input.assessmentId,
        activityId: input.activityId,
        ownerId: input.ownerId,
        ownerType: input.ownerType,
        activityType: input.activityType,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        distanceM: Math.round(input.distanceM),
        durationS: Math.round(input.durationS),
        avgPaceSPerKm: input.avgPaceSPerKm !== null ? Math.round(input.avgPaceSPerKm) : null,
        roomId: input.roomId,
        riskScore: input.result.risk_score,
        riskLevel: input.result.risk_level,
        signals: input.result.signals as unknown as Prisma.InputJsonValue,
        analysis: input.result.analysis as unknown as Prisma.InputJsonValue,
        trackFingerprint: input.result.track_fingerprint,
        configVersion: input.result.config_version,
        modelVersion: input.result.model_version,
        verdict: input.result.verdict,
        reviewState: input.result.verdict === 'flagged' ? 'open' : 'none',
        finalOutcome: null,
        decidedAt: null,
      },
    });

    if (input.result.verdict === 'verified' && input.nextBaseline) {
      await tx.userBaseline.upsert({
        where: { userId_type: { userId: input.ownerId, type: input.activityType } },
        create: {
          userId: input.ownerId,
          type: input.activityType,
          runsCount: input.nextBaseline.runs_count,
          avgPaceSPerKm: input.nextBaseline.avg_pace_s_per_km,
          best5kS: input.nextBaseline.best_5k_s,
          weeklyKm: input.nextBaseline.weekly_km,
        },
        update: {
          runsCount: input.nextBaseline.runs_count,
          avgPaceSPerKm: input.nextBaseline.avg_pace_s_per_km,
          best5kS: input.nextBaseline.best_5k_s,
          weeklyKm: input.nextBaseline.weekly_km,
          updatedAt: new Date(),
        },
      });
    }

    await this.outboxRepo.insertIdempotent(
      {
        id: input.outboxId,
        topic: input.outboxTopic,
        payload: input.outboxPayload,
      },
      tx,
    );
  }
}

function toBaselineInput(row: UserBaseline): UserBaselineInput {
  return {
    runs_count: row.runsCount,
    avg_pace_s_per_km: row.avgPaceSPerKm,
    best_5k_s: row.best5kS,
    weekly_km: row.weeklyKm !== null ? Number(row.weeklyKm) : null,
  };
}
