import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Notification, Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { MetricsService } from '../../common/metrics/metrics.service';
import {
  computeExponentialBackoffMs,
  RenderedNotificationPayload,
  sanitizeDeliveryError,
} from '../../domain';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  PUSH_PROVIDER,
  PushMessage,
  PushPlatform,
  PushProvider,
  PushSendResult,
} from '../push/push-provider.interface';

@Injectable()
export class NotificationWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationWorkerService.name);
  private pollTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  private processing = false;

  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly config: AppConfig,
    private readonly metrics: MetricsService,
    @Inject(PUSH_PROVIDER) private readonly pushProvider: PushProvider,
  ) {}

  onModuleInit(): void {
    if (process.env['DISABLE_WORKERS'] === 'true') {
      return;
    }
    this.start();
  }

  onModuleDestroy(): void {
    this.stop();
  }

  start(): void {
    this.destroyed = false;
    this.scheduleNextPoll(this.config.workerPollIntervalMs);
  }

  stop(): void {
    this.destroyed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async processBatch(): Promise<number> {
    if (this.destroyed || this.processing) {
      return 0;
    }
    this.processing = true;

    try {
      const limit = this.config.workerBatchSize;
      return await this.txHelper.runInTransaction(async (tx) => {
        const rows = await tx.$queryRaw<Notification[]>`
          SELECT
            "id",
            "subject_id",
            "kind",
            "event_id",
            "payload",
            "state",
            "attempts",
            "last_error",
            "next_attempt_at",
            "created_at",
            "updated_at",
            "sent_at"
          FROM "notifications"
          WHERE "state" = 'queued'
            AND "next_attempt_at" <= now()
          ORDER BY "next_attempt_at" ASC, "created_at" ASC, "id" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        `;

        if (rows.length === 0) {
          return 0;
        }

        for (const row of rows) {
          await this.deliverRowInTx(tx, row);
        }
        return rows.length;
      });
    } finally {
      this.processing = false;
    }
  }

  private async deliverRowInTx(tx: Prisma.TransactionClient, row: Notification): Promise<void> {
    const pref = await tx.notificationPref.findUnique({
      where: { subject_id: row.subject_id },
      select: { push_enabled: true },
    });

    if (pref !== null && !pref.push_enabled) {
      await tx.notification.update({
        where: { id: row.id },
        data: { state: 'skipped', last_error: null, updated_at: new Date() },
      });
      this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'skipped' });
      return;
    }

    const activeTokens = await tx.deviceToken.findMany({
      where: { subject_id: row.subject_id, disabled_at: null },
      orderBy: { created_at: 'asc' },
    });

    if (activeTokens.length === 0) {
      await tx.notification.update({
        where: { id: row.id },
        data: { state: 'skipped', last_error: null, updated_at: new Date() },
      });
      this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'skipped' });
      return;
    }

    const parsedPayload = parseNotificationPayload(row.payload);
    let sentCount = 0;
    const retryableResults: Array<Extract<PushSendResult, { status: 'retryable_error' }>> = [];
    const fatalResults: PushSendResult[] = [];
    const attemptedMessages: PushMessage[] = [];

    for (const deviceToken of activeTokens) {
      const msg: PushMessage = {
        token: deviceToken.token,
        platform: deviceToken.platform as PushPlatform,
        title: parsedPayload.title,
        body: parsedPayload.body,
        data: parsedPayload.data,
      };
      attemptedMessages.push(msg);

      let result: PushSendResult;
      try {
        result = await this.pushProvider.send(msg);
      } catch (err) {
        result = {
          status: 'retryable_error',
          error: `transport_exception: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (result.status === 'sent') {
        sentCount += 1;
      } else if (result.status === 'invalid_token') {
        await tx.deviceToken.updateMany({
          where: { id: deviceToken.id, disabled_at: null },
          data: { disabled_at: new Date(), updated_at: new Date() },
        });
        this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'invalid_token' });
        fatalResults.push(result);
      } else if (result.status === 'retryable_error') {
        retryableResults.push(result);
      } else {
        fatalResults.push(result);
      }
    }

    const nextAttemptCount = row.attempts + 1;
    const now = new Date();

    if (sentCount > 0) {
      await tx.notification.update({
        where: { id: row.id },
        data: {
          state: 'sent',
          attempts: nextAttemptCount,
          last_error: null,
          sent_at: now,
          updated_at: now,
        },
      });
      this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'sent' });
      return;
    }

    if (retryableResults.length > 0) {
      const primary = retryableResults[0]!;
      const safeError = sanitizeDeliveryError(primary, attemptedMessages);
      if (nextAttemptCount >= this.config.maxDeliveryAttempts) {
        await tx.notification.update({
          where: { id: row.id },
          data: {
            state: 'failed',
            attempts: nextAttemptCount,
            last_error: safeError,
            updated_at: now,
          },
        });
        this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'failed' });
        this.logger.warn(
          {
            notification_id: row.id,
            kind: row.kind,
            attempts: nextAttemptCount,
            last_error: safeError,
          },
          'Notification delivery exhausted retries and failed',
        );
        return;
      }

      const delayMs = computeExponentialBackoffMs(
        nextAttemptCount,
        this.config.workerRetryBaseMs,
        this.config.workerRetryMaxMs,
        primary.retryAfterMs,
      );
      await tx.notification.update({
        where: { id: row.id },
        data: {
          state: 'queued',
          attempts: nextAttemptCount,
          last_error: safeError,
          next_attempt_at: new Date(now.getTime() + delayMs),
          updated_at: now,
        },
      });
      this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'retry' });
      return;
    }

    const primaryFailure = fatalResults[0] ?? {
      status: 'fatal_error' as const,
      error: 'delivery_failed',
    };
    const safeError = sanitizeDeliveryError(primaryFailure, attemptedMessages);
    await tx.notification.update({
      where: { id: row.id },
      data: {
        state: 'failed',
        attempts: nextAttemptCount,
        last_error: safeError,
        updated_at: now,
      },
    });
    this.metrics.deliveriesTotal.inc({ kind: row.kind, outcome: 'failed' });
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.destroyed) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.processBatch().finally(() => {
        if (!this.destroyed) {
          this.scheduleNextPoll(this.config.workerPollIntervalMs);
        }
      });
    }, delayMs);
  }
}

function parseNotificationPayload(raw: Prisma.JsonValue): RenderedNotificationPayload {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const record = obj as Record<string, unknown>;
  const title =
    typeof record.title === 'string' && record.title.length > 0 ? record.title : 'ChaloBhaage';
  const body = typeof record.body === 'string' ? record.body : '';
  const dataRecord =
    record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : {};

  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(dataRecord)) {
    if (v !== undefined && v !== null) {
      data[k] = String(v);
    }
  }
  return { title, body, data };
}
