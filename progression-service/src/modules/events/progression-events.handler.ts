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
  'activity.rejected',
  'activity.deleted',
  'appeal.resolved',
  'race.finished',
  'room.results_updated',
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
            splits?: number[];
            room_id?: string | null;
          }>,
        );
        return;

      case 'activity.rejected':
        await this.handleActivityRejected(
          envelope as EventEnvelope<{
            activity_id: string;
            owner_id: string;
            owner_type: OwnerType;
            type: ActivityType;
            started_at: string;
            distance_m: number;
            room_id: string | null;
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

      case 'room.results_updated':
        await this.handleRoomResultsUpdated(
          envelope as EventEnvelope<{
            room_id: string;
            trigger_activity_id?: string | null;
            trigger_subject_id?: string | null;
            affected_members: Array<{
              subject_id: string;
              subject_type: string;
              disqualified: boolean;
              restored: boolean;
            }>;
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
      room_id?: string | null;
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
        await this.progressionService.linkVerifiedRaceActivityInTx?.(tx, {
          activity_id: envelope.payload.activity_id,
          user_id: envelope.payload.owner_id,
          room_id: envelope.payload.room_id ?? null,
          occurred_at: new Date(envelope.occurred_at),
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

  private async handleActivityRejected(
    envelope: EventEnvelope<{
      activity_id: string;
      owner_id: string;
      owner_type: OwnerType;
      type: ActivityType;
      started_at: string;
      distance_m: number;
      room_id: string | null;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      if (envelope.payload.owner_type !== 'user') {
        return;
      }
      await this.progressionService.revokeActivityStreakDayInTx(tx, {
        activity_id: envelope.payload.activity_id,
        user_id: envelope.payload.owner_id,
        type: envelope.payload.type,
        started_at: envelope.payload.started_at,
      });
      await this.progressionService.revokeActivityStatsAndRatingInTx?.(tx, {
        activity_id: envelope.payload.activity_id,
        user_id: envelope.payload.owner_id,
        type: envelope.payload.type,
        distance_m: envelope.payload.distance_m,
        room_id: envelope.payload.room_id ?? null,
        occurred_at: new Date(envelope.occurred_at),
        trace_id: envelope.trace_id,
      });
      await this.areaRanksService?.syncUserRankingsInTx(tx, envelope.payload.owner_id);
      if (this.rankCache?.invalidateUser) {
        await this.rankCache.invalidateUser(envelope.payload.owner_id);
      }
    });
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
        await this.progressionService.revokeActivityStatsAndRatingInTx?.(tx, {
          activity_id: envelope.payload.activity_id,
          user_id: envelope.payload.user_id,
          type: 'run',
          occurred_at: new Date(envelope.occurred_at),
          trace_id: envelope.trace_id,
        });
        await this.areaRanksService?.syncUserRankingsInTx(tx, envelope.payload.user_id);
        if (this.rankCache?.invalidateUser) {
          await this.rankCache.invalidateUser(envelope.payload.user_id);
        }
        return;
      }

      if (envelope.payload.outcome === 'overturned') {
        await this.progressionService.restoreActivityFromAppealInTx?.(tx, {
          activity_id: envelope.payload.activity_id,
          user_id: envelope.payload.user_id,
          occurred_at: new Date(envelope.occurred_at),
          trace_id: envelope.trace_id,
        });
        await this.areaRanksService?.syncUserRankingsInTx(tx, envelope.payload.user_id);
        if (this.rankCache?.invalidateUser) {
          await this.rankCache.invalidateUser(envelope.payload.user_id);
        }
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
        occurred_at: new Date(envelope.occurred_at),
        mark_deleted: true,
        trace_id: envelope.trace_id,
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

  private async handleRoomResultsUpdated(
    envelope: EventEnvelope<{
      room_id: string;
      trigger_activity_id?: string | null;
      trigger_subject_id?: string | null;
      affected_members: Array<{
        subject_id: string;
        subject_type: string;
        disqualified: boolean;
        restored: boolean;
      }>;
      participant_updates?: Array<{
        member_id?: string;
        subject_id: string;
        subject_type: string;
        rank: number | null;
        tied: boolean;
        status: 'valid' | 'disqualified' | 'dnf';
        activity_id?: string | null;
      }>;
    }>,
  ): Promise<void> {
    await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
      await this.progressionService.handleRoomResultsUpdatedInTx?.(tx, {
        room_id: envelope.payload.room_id,
        trigger_activity_id: envelope.payload.trigger_activity_id ?? null,
        trigger_subject_id: envelope.payload.trigger_subject_id ?? null,
        affected_members: envelope.payload.affected_members,
        participant_updates: envelope.payload.participant_updates,
        occurred_at: new Date(envelope.occurred_at),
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
