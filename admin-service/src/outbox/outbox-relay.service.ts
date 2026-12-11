import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Outbox } from '@prisma/client';
import * as amqp from 'amqplib';
import { AppConfig } from '../common/config/app.config';
import { TransactionHelper } from '../prisma/transaction.helper';
import { PrismaOutboxRepository } from '../repositories/prisma-outbox.repository';

export const OUTBOX_EXCHANGE = 'chalobhaage.events';

/**
 * Reliable transactional outbox relay aligned with wallet-service:
 * - Shared connectPromise prevents duplicate concurrent AMQP dials.
 * - destroyed flag halts timers/reconnects cleanly on shutdown.
 * - Claims unpublished rows with FOR UPDATE SKIP LOCKED and waits for publisher confirm.
 */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.ConfirmChannel | null = null;
  private connectPromise: Promise<amqp.ConfirmChannel> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  private flushing = false;
  private consecutiveFailures = 0;

  constructor(
    private readonly txHelper: TransactionHelper,
    private readonly outboxRepo: PrismaOutboxRepository,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    if (process.env['DISABLE_RABBITMQ'] === 'true') {
      return;
    }
    this.start().catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Initial RabbitMQ relay connection failed; retrying in background',
      );
      this.scheduleReconnect();
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async start(): Promise<void> {
    this.destroyed = false;
    await this.ensureConnected();
    this.scheduleNextPoll(this.config.outboxPollIntervalMs);
  }

  async stop(): Promise<void> {
    this.destroyed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectPromise = null;
    await this.closeHandles();
  }

  isConnected(): boolean {
    return !this.destroyed && this.channel !== null && this.connection !== null;
  }

  async ensureConnected(): Promise<amqp.ConfirmChannel> {
    if (this.destroyed) {
      throw new Error('OutboxRelayService has been destroyed');
    }
    if (this.channel) {
      return this.channel;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.dialRabbitMq().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async dialRabbitMq(): Promise<amqp.ConfirmChannel> {
    const conn = await amqp.connect(this.config.rabbitmqUrl);
    if (this.destroyed) {
      await conn.close().catch(() => undefined);
      throw new Error('OutboxRelayService destroyed during connect');
    }
    this.connection = conn;

    conn.on('error', (err: Error) => {
      if (!this.destroyed) {
        this.logger.warn({ err: err.message }, 'RabbitMQ relay connection error');
      }
    });
    conn.on('close', () => {
      this.connection = null;
      this.channel = null;
      if (!this.destroyed) {
        this.logger.warn('RabbitMQ relay connection closed; scheduling reconnect');
        this.scheduleReconnect();
      }
    });

    const ch = await conn.createConfirmChannel();
    if (this.destroyed) {
      await ch.close().catch(() => undefined);
      await conn.close().catch(() => undefined);
      this.connection = null;
      throw new Error('OutboxRelayService destroyed during channel setup');
    }
    this.channel = ch;

    ch.on('error', (err: Error) => {
      if (!this.destroyed) {
        this.logger.warn({ err: err.message }, 'RabbitMQ relay channel error');
      }
    });
    ch.on('close', () => {
      this.channel = null;
    });

    await ch.assertExchange(OUTBOX_EXCHANGE, 'topic', { durable: true });
    this.consecutiveFailures = 0;
    this.logger.log('OutboxRelayService connected to RabbitMQ');
    return ch;
  }

  async flushBatch(): Promise<number> {
    if (this.destroyed || this.flushing) {
      return 0;
    }
    this.flushing = true;

    try {
      let channel: amqp.ConfirmChannel;
      try {
        channel = await this.ensureConnected();
      } catch {
        this.consecutiveFailures += 1;
        return 0;
      }

      const publishedCount = await this.txHelper.runInTransaction(async (tx) => {
        const rows = await this.outboxRepo.fetchUnpublished(this.config.outboxBatchSize, tx);
        if (rows.length === 0) {
          return 0;
        }

        let published = 0;
        for (const row of rows) {
          try {
            await this.publishConfirmed(channel, row);
            await this.outboxRepo.markPublished(row.id, tx);
            published += 1;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await this.outboxRepo.incrementAttempt(row.id, msg, tx);
            this.consecutiveFailures += 1;
            this.logger.warn(
              { outbox_id: row.id, routing_key: row.routing_key, err: msg },
              'Failed publishing outbox row; stopping batch to preserve ordering',
            );
            await this.closeHandles();
            break;
          }
        }
        return published;
      });

      if (publishedCount > 0) {
        this.consecutiveFailures = 0;
      }
      return publishedCount;
    } finally {
      this.flushing = false;
    }
  }

  private async publishConfirmed(channel: amqp.ConfirmChannel, row: Outbox): Promise<void> {
    const body = Buffer.from(JSON.stringify(row.payload), 'utf8');
    await new Promise<void>((resolve, reject) => {
      channel.publish(
        OUTBOX_EXCHANGE,
        row.routing_key,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: row.id,
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  private scheduleNextPoll(baseDelayMs: number): void {
    if (this.destroyed) {
      return;
    }
    const backoffMs =
      this.consecutiveFailures > 0
        ? Math.min(30_000, baseDelayMs * Math.pow(2, Math.min(this.consecutiveFailures, 5)))
        : baseDelayMs;

    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.flushBatch().finally(() => {
        if (!this.destroyed) {
          this.scheduleNextPoll(this.config.outboxPollIntervalMs);
        }
      });
    }, backoffMs);
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) {
      return;
    }
    this.consecutiveFailures += 1;
    const delayMs = Math.min(10_000, 500 * Math.pow(2, Math.min(this.consecutiveFailures - 1, 5)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected().catch(() => {
        this.scheduleReconnect();
      });
    }, delayMs);
  }

  private async closeHandles(): Promise<void> {
    const ch = this.channel;
    const conn = this.connection;
    this.channel = null;
    this.connection = null;
    if (ch) {
      await ch.close().catch(() => undefined);
    }
    if (conn) {
      await conn.close().catch(() => undefined);
    }
  }
}
