import { ActivityOutcome, Prisma } from '@prisma/client';

export const OUTCOME_REPOSITORY = Symbol('OUTCOME_REPOSITORY');

export interface OutcomeRepository {
  upsertCoinsAwarded(
    activityId: string,
    coinsAwarded: number,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityOutcome>;

  upsertLevel(
    activityId: string,
    level: number,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityOutcome>;

  findByActivityId(
    activityId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<ActivityOutcome | null>;
}
