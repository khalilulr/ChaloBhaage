import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { generateEventId } from '../../common/ids/generate-id';
import { ActivityType, evaluateLevelClear, LevelClearDecision, OwnerType } from '../../domain';
import { ContractValidatorService } from '../events/contract-validator.service';
import { AccessCacheService } from './access-cache.service';

export interface ActivityVerifiedInput {
  activity_id: string;
  owner_id: string;
  owner_type: OwnerType;
  type: ActivityType;
  distance_m: number;
  duration_s: number;
  occurred_at?: string;
  trace_id: string;
}

@Injectable()
export class LevelsService {
  constructor(
    private readonly configCache: ConfigCacheService,
    private readonly accessCache: AccessCacheService,
    private readonly contracts: ContractValidatorService,
  ) {}

  async handleActivityVerifiedInTx(
    tx: Prisma.TransactionClient,
    input: ActivityVerifiedInput,
    now = new Date(),
  ): Promise<LevelClearDecision> {
    if (input.owner_type !== 'user') {
      return { clear: false, reason: 'guest_ignored' };
    }

    const existingForActivity = await tx.levelRecord.findFirst({
      where: { activity_id: input.activity_id },
      select: { level_number: true },
    });
    if (existingForActivity) {
      return { clear: false, reason: 'already_recorded' };
    }

    // Check level access before taking row lock on user_levels so cache-miss HTTP calls
    // do not hold database locks while still rolling back processed_events on 503/failure.
    const access = await this.accessCache.checkLevelAccess(input.owner_id, tx, now);
    const isPremium = await this.accessCache.isPremium(input.owner_id, tx, now);

    await tx.$executeRaw`
      INSERT INTO "user_levels" ("user_id", "current_level", "updated_at")
      VALUES (${input.owner_id}, 1, now())
      ON CONFLICT ("user_id") DO NOTHING
    `;

    const lockedRows = await tx.$queryRaw<Array<{ user_id: string; current_level: number }>>`
      SELECT "user_id", "current_level"
      FROM "user_levels"
      WHERE "user_id" = ${input.owner_id}
      FOR UPDATE
    `;
    const currentLevel = lockedRows[0]?.current_level ?? 1;

    const snapshot = this.configCache.getSnapshot();
    const levelConfig = snapshot.levels.find((l) => l.level === currentLevel);

    const existingLevelRecord = await tx.levelRecord.findUnique({
      where: {
        user_id_level_number: {
          user_id: input.owner_id,
          level_number: currentLevel,
        },
      },
      select: { level_number: true },
    });

    const decision = evaluateLevelClear({
      ownerType: input.owner_type,
      activityType: input.type,
      distanceM: input.distance_m,
      durationS: input.duration_s,
      currentLevel,
      levelConfig,
      isPremium,
      isBlocked: access.blocked,
      alreadyRecordedCurrentLevel: existingLevelRecord !== null,
    });

    if (!decision.clear) {
      return decision;
    }

    await tx.levelRecord.create({
      data: {
        user_id: input.owner_id,
        level_number: decision.level,
        state: 'cleared',
        activity_id: input.activity_id,
        config_version: snapshot.version,
        at: now,
      },
    });

    await tx.userLevel.update({
      where: { user_id: input.owner_id },
      data: {
        current_level: decision.nextLevel,
        updated_at: now,
      },
    });

    const eventId = generateEventId();
    const envelope = {
      event_id: eventId,
      type: 'level.cleared',
      version: 1,
      occurred_at: now.toISOString(),
      producer: 'progression-service',
      trace_id: input.trace_id,
      payload: {
        user_id: input.owner_id,
        level: decision.level,
        activity_id: input.activity_id,
        coin_reward: decision.coinReward,
      },
    };

    const validation = this.contracts.validate('level.cleared', envelope);
    if (!validation.valid) {
      throw new Error(`Invalid outgoing level.cleared event: ${validation.reason}`);
    }

    await tx.outbox.create({
      data: {
        id: eventId,
        topic: 'level.cleared',
        payload: envelope as Prisma.InputJsonValue,
      },
    });

    return decision;
  }
}
