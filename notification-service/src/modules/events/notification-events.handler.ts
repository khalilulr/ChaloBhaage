import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import {
  TEMPLATES_CONFIG_PROVIDER,
  TemplatesConfigProvider,
} from '../../common/config/templates-config.provider';
import { DomainEventEnvelope, mapEventToNotifications } from '../../domain';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { NotificationsService } from '../notifications/notifications.service';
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
  'activity.flagged',
  'activity.rejected',
  'appeal.resolved',
  'room.results_updated',
  'level.cleared',
  'rank.changed',
  'badge.awarded',
  'user.levels_blocked.changed',
  'account.merged',
  'subject.deleted',
] as const;

export type ConsumedEventType = (typeof CONSUMED_EVENT_TYPES)[number];

@Injectable()
export class NotificationEventsHandler {
  private readonly logger = new Logger(NotificationEventsHandler.name);

  constructor(
    private readonly config: AppConfig,
    private readonly contracts: ContractValidatorService,
    private readonly processedEvents: ProcessedEventsService,
    private readonly notificationsService: NotificationsService,
    private readonly accountMergeService: AccountMergeService,
    private readonly subjectPurgeService: SubjectPurgeService,
    private readonly txHelper: TransactionHelper,
    @Inject(TEMPLATES_CONFIG_PROVIDER)
    private readonly templatesProvider: TemplatesConfigProvider,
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

    const envelope = rawEnvelope as DomainEventEnvelope;

    if (expectedEventType === 'account.merged') {
      const payload = envelope.payload as {
        merge_id: string;
        guest_id: string;
        user_id: string;
      };
      await this.processedEvents.runOnce(envelope.event_id, async (tx) => {
        await this.accountMergeService.mergeInTx(tx, {
          merge_id: payload.merge_id,
          guest_id: payload.guest_id,
          user_id: payload.user_id,
          trace_id: envelope.trace_id,
        });
      });
      return;
    }

    if (expectedEventType === 'subject.deleted') {
      if (await this.processedEvents.exists(envelope.event_id)) {
        return;
      }
      const payload = envelope.payload as {
        subject_id: string;
        subject_type: 'guest' | 'user';
      };
      const result = await this.subjectPurgeService.purgeSubjectInBatches(
        payload.subject_id,
        this.config.mergeBatchSize,
      );
      this.logger.log(
        { subject_id: payload.subject_id, ...result },
        'Purged subject notification data',
      );
      await this.processedEvents.markProcessed(envelope.event_id);
      return;
    }

    if (await this.processedEvents.exists(envelope.event_id)) {
      return;
    }

    const decision = mapEventToNotifications(envelope, this.templatesProvider.getConfig());
    if (decision.action === 'skip') {
      await this.processedEvents.markProcessed(envelope.event_id);
      return;
    }

    await this.txHelper.runInTransaction(async (tx) => {
      for (const notification of decision.notifications) {
        await this.notificationsService.enqueueNotificationInTx(tx, notification);
      }
      await this.processedEvents.markProcessed(envelope.event_id, tx);
    });
  }
}
