import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { generateAuditId } from '../../common/ids/generate-id';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { buildConfigPublishedEnvelope } from '../config/config-event.factory';
import { PrismaOutboxRepository } from '../events/outbox.repository';

interface DueVersionRow {
  version: number;
  effective_at: Date;
}

/**
 * Announces scheduled config versions once their `effective_at` timestamp is reached.
 * Uses `FOR UPDATE SKIP LOCKED` + `announced_at IS NULL` guard so each version is
 * announced exactly once.
 */
@Injectable()
export class AnnounceSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AnnounceSchedulerService.name);
  private pollTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  private running = false;

  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly outboxRepo: PrismaOutboxRepository,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    if (process.env['DISABLE_SCHEDULER'] === 'true') {
      return;
    }
    this.scheduleNext(this.config.announcePollIntervalMs);
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async runOnce(now = new Date()): Promise<number> {
    if (this.running) {
      return 0;
    }
    this.running = true;

    try {
      return await this.txHelper.runInTransaction(async (tx) => {
        const dueRows = await tx.$queryRaw<DueVersionRow[]>`
          SELECT "version", "effective_at"
          FROM "config_versions"
          WHERE "announced_at" IS NULL
            AND "effective_at" <= ${now}
          ORDER BY "version" ASC
          FOR UPDATE SKIP LOCKED
        `;

        let announcedCount = 0;
        for (const row of dueRows) {
          const updated = await tx.configVersion.updateMany({
            where: {
              version: row.version,
              announced_at: null,
            },
            data: {
              announced_at: now,
            },
          });
          if (updated.count === 0) {
            continue;
          }

          await tx.auditLog.create({
            data: {
              id: generateAuditId(),
              actor_id: 'system',
              actor_role: 'system',
              action: 'config.announce',
              target: `version:${row.version}`,
              before: { announced_at: null } as Prisma.InputJsonValue,
              after: {
                announced_at: now.toISOString(),
                effective_at: row.effective_at.toISOString(),
              } as Prisma.InputJsonValue,
              at: now,
            },
          });

          const { eventId, envelope } = buildConfigPublishedEnvelope(
            row.version,
            row.effective_at,
            now,
          );
          await this.outboxRepo.insert(
            {
              id: eventId,
              event_type: 'config.published',
              routing_key: 'config.published',
              payload: envelope,
            },
            tx,
          );

          announcedCount += 1;
        }

        return announcedCount;
      });
    } finally {
      this.running = false;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.destroyed) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runOnce()
        .catch((err) => {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Scheduled config announcement pass failed',
          );
        })
        .finally(() => {
          if (!this.destroyed) {
            this.scheduleNext(this.config.announcePollIntervalMs);
          }
        });
    }, delayMs);
  }
}
