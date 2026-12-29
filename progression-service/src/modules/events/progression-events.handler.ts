import { Injectable, Logger, Optional } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { ActivityType, OwnerType } from '../../domain';
import { AccessCacheService, VerificationUnavailableError } from '../levels/access-cache.service';
import { LevelsService } from '../levels/levels.service';
import { AreaRanksService } from '../progression/area-ranks.service';
import { ProgressionService, RaceResultMemberInput } from '../progression/progression.service';
import { RankCacheService } from '../progression/rank-cache.service';
import { AccountMergeService } from './account-merge.service';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';
import { SubjectPurgeService } from './subject-purge.service';

export class NonRetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableEventError';
  }
}

export class RetryableEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableEventError';
  }
}

export const CONSUMED_EVENT_TYPES = [
  'activity.verified',
  'activity.deleted',
  'appeal.resolved',
  'race.finished',
  'premium.changed',
  'user.levels_blocked.changed',
  'shop.purchased',
  'config.published',
  'account.merged',
  'subject.deleted',
] as const;

export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  trace_id: string;
  payload: T;
}

@Injectable()
export class ProgressionEventsHandler {
  private readonly logger = new Logger(ProgressionEventsHandler.name);

  constructor(
    private readonly config: AppConfig,
    private readonly contracts: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly levelsService: LevelsService,
    private readonly accessCache: AccessCacheService,
    private readonly configCache: ConfigCacheService,
    private readonly progressionService: ProgressionService,
    private readonly accountMergeService: AccountMergeService,
    private readonly subjectPurgeService: SubjectPurgeService,
    @Optional() private readonly areaRanksService?: AreaRanksService,
    @Optional() private readonly rankCache?: RankCacheService,
  ) {}

  async handleRaw(expectedEventType: ConsumedEventType, rawJson: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new NonRetryableEventError('INVALID_JSON: Malformed JSON event message.');
    }
    await this.handleEnvelope(expectedEventType, parsed);
  }

  async handleEnvelope(expectedEventType: ConsumedEventType, rawEnvelope: unknown): Promise<void> {
    const check = this.contracts.validate(expectedEventType, rawEnvelope);
    if (!check.valid) {
      throw new NonRetryableEventError(`SCHEMA_VALIDATION_FAILED: ${check.reason}`);
    }

    const envelope = rawEnvelope as EventEnvelope;

    switch (expectedEventType) {
      case 'activity.verified':
        await this.handleActivityVerified(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
            type: ActivityType;
            started_at: string;
            distance_m: number;
            duration_s: number;
            avg_pace_s_per_km: number;
            best_km_s: number | null;
          }>,
        );
        return;

      case 'appeal.resolved':
        await this.handleAppealResolved(
          envelope as EventEnvelope<{
            appeal_id: string;
            activity_id: string;
            user_id: string;
            outcome: 'overturned' | 'upheld';
          }>,
        );
        return;

      case 'activity.deleted':
        await this.handleActivityDeleted(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
            type: ActivityType;
            previous_status: string;
            started_at: string;
            deleted_at: string;
          }>,
        );
        return;

      case 'race.finished':
        await this.handleRaceFinished(
          envelope as EventEnvelope<{
            room_id: string;
            mode: 'timed' | 'distance';
            results: RaceResultMemberInput[];
          }>,
        );
        return;

      case 'premium.changed':
        await this.handlePremiumChanged(
          envelope as EventEnvelope<{
            user_id: string;
            premium: boolean;
            premium_until: string | null;
          }>,
        );
        return;

      case 'user.levels_blocked.changed':
        await this.handleLevelsBlockedChanged(
          envelope as EventEnvelope<{
            user_id: string;
            blocked: boolean;
            blocked_until: string | null;
          }>,
        );
        return;

      case 'shop.purchased':
        await this.handleShopPurchased(
          envelope as EventEnvelope<{
            user_id: string;
            purchase_id: string;
            item_id: string;
            item_type: string;
          }>,
        );
        return;

      case 'config.published':
        await this.handleConfigPublished(
          envelope as EventEnvelope<{
            version: number;
            effective_at: string;
          }>,
        );
        return;

      case 'account.merged':
        await this.handleAccountMerged(
          envelope as EventEnvelope<{
            merge_id: string;
            guest_id: string;
            user_id: string;
          }>,
        );
        return;

      case 'subject.deleted':
        await this.handleSubjectDeleted(
          envelope as EventEnvelope<{
            subject_id: string;
            subject_type: 'guest' | 'user';
          }>,
        );
        return;
    }
  }

  private async handleActivityVerified(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      type: ActivityType;
      started_at: string;
      distance_m: number;
      duration_s: number;
      avg_pace_s_per_km: number;
      best_km_s: number | null;
      splits?: number[];
    }>,
  ): Promise<void> {
    try {
      await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
        if (envelope.payload.owner_type !== 'user') {
          return;
        }
        await this.levelsService.handleActivityVerifiedInTx(tx, {
          activity_id: envelope.payload.activity_id,
          owner_id: envelope.payload.owner_id,
          owner_type: envelope.payload.owner_type,
          type: envelope.payload.type,
          distance_m: envelope.payload.distance_m,
          duration_s: envelope.payload.duration_s,
          occurred_at: envelope.occurred_at,
          trace_id: envelope.trace_id,
        });
        await this.progressionService.processActivityProgressionInTx(tx, {
          activity_id: envelope.payload.activity_id,
          owner_id: envelope.payload.owner_id,
          owner_type: envelope.payload.owner_type,
          type: envelope.payload.type,
          started_at: envelope.payload.started_at,
          distance_m: envelope.payload.distance_m,
          duration_s: envelope.payload.duration_s,
          avg_pace_s_per_km: envelope.payload.avg_pace_s_per_km,
          best_km_s: envelope.payload.best_km_s,
          splits: envelope.payload.splits,
          trace_id: envelope.trace_id,
        });
      });
    } catch (err) {
      if (err instanceof VerificationUnavailableError) {
        throw new RetryableEventError(err.message);
      }
      throw err;
    }
  }

  private async handleAppealResolved(
    envelope: EventEnvelope<{
      appeal_id: string;
      activity_id: string;
      user_id: string;
      outcome: 'overturned' | 'upheld';
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      if (envelope.payload.outcome === 'upheld') {
        await this.progressionService.revokeActivityStreakDayInTx(tx, {
          activity_id: envelope.payload.activity_id,
          user_id: envelope.payload.user_id,
        });
      }
    });
  }

  private async handleActivityDeleted(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      type: ActivityType;
      previous_status: string;
      started_at: string;
      deleted_at: string;
      distance_m?: number;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      if (envelope.payload.owner_type !== 'user') {
        return;
      }
      await this.progressionService.revokeActivityStreakDayInTx(tx, {
        activity_id: envelope.payload.activity_id,
        user_id: envelope.payload.owner_id,
      });
      await this.progressionService.revokeActivityStatsAndRatingInTx?.(tx, {
        activity_id: envelope.payload.activity_id,
        user_id: envelope.payload.owner_id,
        type: envelope.payload.type,
        distance_m: envelope.payload.distance_m,
      });
      await this.areaRanksService?.syncUserRankingsInTx(tx, envelope.payload.owner_id);
      if (this.rankCache?.invalidateUser) {
        await this.rankCache.invalidateUser(envelope.payload.owner_id);
      }
    });
  }

  private async handleRaceFinished(
    envelope: EventEnvelope<{
      room_id: string;
      mode: 'timed' | 'distance';
      results: RaceResultMemberInput[];
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.progressionService.processRaceFinishedInTx(tx, {
        room_id: envelope.payload.room_id,
        mode: envelope.payload.mode,
        results: envelope.payload.results,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handlePremiumChanged(
    envelope: EventEnvelope<{
      user_id: string;
      premium: boolean;
      premium_until: string | null;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.accessCache.updatePremiumCache(
        {
          user_id: envelope.payload.user_id,
          premium: envelope.payload.premium,
          premium_until: envelope.payload.premium_until,
          occurred_at: envelope.occurred_at,
        },
        tx,
      );
    });
  }

  private async handleLevelsBlockedChanged(
    envelope: EventEnvelope<{
      user_id: string;
      blocked: boolean;
      blocked_until: string | null;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.accessCache.updateLevelsBlockCache(
        {
          user_id: envelope.payload.user_id,
          blocked: envelope.payload.blocked,
          blocked_until: envelope.payload.blocked_until,
          occurred_at: envelope.occurred_at,
        },
        tx,
      );
      await this.areaRanksService?.syncUserRankingsInTx(tx, envelope.payload.user_id);
      this.rankCache?.invalidatePrefix('areaRanks:');
    });
  }

  private async handleShopPurchased(
    envelope: EventEnvelope<{
      user_id: string;
      purchase_id: string;
      item_id: string;
      item_type: string;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      if (envelope.payload.item_type === 'streak_freeze') {
        await this.progressionService.addStreakFreezeInTx(tx, envelope.payload.user_id);
      }
    });
  }

  private async handleConfigPublished(
    envelope: EventEnvelope<{
      version: number;
      effective_at: string;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async () => {
      await this.configCache.handleConfigPublished(envelope.payload.version);
    });
  }

  private async handleAccountMerged(
    envelope: EventEnvelope<{
      merge_id: string;
      guest_id: string;
      user_id: string;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.accountMergeService.mergeInTx(tx, {
        merge_id: envelope.payload.merge_id,
        guest_id: envelope.payload.guest_id,
        user_id: envelope.payload.user_id,
        trace_id: envelope.trace_id,
      });
    });
  }

  private async handleSubjectDeleted(
    envelope: EventEnvelope<{
      subject_id: string;
      subject_type: 'guest' | 'user';
    }>,
  ): Promise<void> {
    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    const result = await this.subjectPurgeService.purgeSubjectInBatches(
      envelope.payload.subject_id,
      this.config.mergeBatchSize,
    );
    this.rankCache?.invalidatePrefix('areaRanks:');
    this.logger.log(
      { subject_id: envelope.payload.subject_id, ...result },
      'Purged subject progression data',
    );
    await this.processedEvents.markProcessed(envelope.event_id);
  }
}
