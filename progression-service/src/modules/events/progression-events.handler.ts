import { Injectable } from '@nestjs/common';
import { ConfigCacheService } from '../../common/config/config-cache.service';
import { ActivityType, OwnerType } from '../../domain';
import { AccessCacheService, VerificationUnavailableError } from '../levels/access-cache.service';
import { LevelsService } from '../levels/levels.service';
import { ContractValidatorService } from './contract-validator.service';
import { ProcessedEventsService } from './processed-events.service';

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
  'premium.changed',
  'user.levels_blocked.changed',
  'config.published',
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
  constructor(
    private readonly contracts: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly levelsService: LevelsService,
    private readonly accessCache: AccessCacheService,
    private readonly configCache: ConfigCacheService,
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
            distance_m: number;
            duration_s: number;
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

      case 'config.published':
        await this.handleConfigPublished(
          envelope as EventEnvelope<{
            version: number;
            effective_at: string;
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
      distance_m: number;
      duration_s: number;
    }>,
  ): Promise<void> {
    try {
      await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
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
      });
    } catch (err) {
      if (err instanceof VerificationUnavailableError) {
        throw new RetryableEventError(err.message);
      }
      throw err;
    }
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
}
