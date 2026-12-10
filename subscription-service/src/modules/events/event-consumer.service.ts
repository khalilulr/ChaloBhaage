import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as amqp from 'amqplib';
import { AppConfig } from '../../common/config/app.config';
import { MetricsService } from '../../common/metrics/metrics.service';
import { OUTBOX_EXCHANGE } from './outbox-relay.service';
import {
  CONSUMED_EVENT_TYPES,
  ConsumedEventType,
  NonRetryableEventError,
  SubscriptionEventsHandler,
} from './subscription-events.handler';

export const RETRY_EXCHANGE = 'chalobhaage.events.retry';
export const DLX_EXCHANGE = 'chalobhaage.events.dlx';
export const MAX_RETRY_ATTEMPTS = 5;

export function queueNameFor(eventType: ConsumedEventType): string {
  return `subscription.${eventType}.queue`;
}

export function retryQueueNameFor(eventType: ConsumedEventType, tier: number): string {
  return `subscription.${eventType}.retry.${tier}.queue`;
}

export function dlqNameFor(eventType: ConsumedEventType): string {
  return `subscription.${eventType}.dlq`;
}

@Injectable()
export class EventConsumerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EventConsumerService.name);
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.ConfirmChannel | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  private connectPromise: Promise<void> | null = null;
  private reconnectAttempt = 0;
  readonly deadLetterCounts = new Map<string, number>();

  constructor(
    private readonly config: AppConfig,
    private readonly handler: SubscriptionEventsHandler,
    private readonly metrics: MetricsService,
  ) {}

  onModuleInit(): void {
    if (process.env['DISABLE_RABBITMQ'] === 'true') {
      return;
    }
    this.start().catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Initial RabbitMQ consumer connection failed; retrying in background',
      );
      this.scheduleReconnect();
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async start(): Promise<void> {
    this.destroyed = false;
    await this.connectAndConsume();
  }

  async stop(): Promise<void> {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.closeHandles();
  }

  connectAndConsume(): Promise<void> {
    if (this.destroyed || this.channel) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const attempt = this.doConnectAndConsume().finally(() => {
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
      }
    });
    this.connectPromise = attempt;
    return attempt;
  }

  private async doConnectAndConsume(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const conn = await amqp.connect(this.config.rabbitmqUrl);
    if (this.destroyed) {
      await conn.close().catch(() => undefined);
      return;
    }
    this.connection = conn;

    conn.on('error', (err) => {
      if (!this.destroyed) {
        this.logger.warn({ err: err.message }, 'RabbitMQ consumer connection error');
      }
    });
    conn.on('close', () => {
      this.connection = null;
      this.channel = null;
      if (!this.destroyed) {
        this.logger.warn('RabbitMQ consumer connection closed; scheduling reconnect');
        this.scheduleReconnect();
      }
    });

    const ch = await conn.createConfirmChannel();
    if (this.destroyed) {
      await ch.close().catch(() => undefined);
      await conn.close().catch(() => undefined);
      this.connection = null;
      return;
    }
    this.channel = ch;
    await ch.prefetch(this.config.consumerPrefetch);

    ch.on('error', (err) => {
      if (!this.destroyed) {
        this.logger.warn({ err: err.message }, 'RabbitMQ consumer channel error');
      }
    });
    ch.on('close', () => {
      this.channel = null;
    });

    await ch.assertExchange(OUTBOX_EXCHANGE, 'topic', { durable: true });
    await ch.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
    await ch.assertExchange(DLX_EXCHANGE, 'direct', { durable: true });

    const delays = this.config.retryDelaysMs;

    for (const eventType of CONSUMED_EVENT_TYPES) {
      const mainQueue = queueNameFor(eventType);
      const dlq = dlqNameFor(eventType);

      await ch.assertQueue(dlq, { durable: true });
      await ch.bindQueue(dlq, DLX_EXCHANGE, dlq);

      await ch.assertQueue(mainQueue, { durable: true });
      await ch.bindQueue(mainQueue, OUTBOX_EXCHANGE, eventType);

      for (let tier = 1; tier <= MAX_RETRY_ATTEMPTS; tier++) {
        const retryQ = retryQueueNameFor(eventType, tier);
        const ttlMs = delays[Math.min(tier - 1, delays.length - 1)];
        await ch.assertQueue(retryQ, {
          durable: true,
          arguments: {
            'x-message-ttl': ttlMs,
            'x-dead-letter-exchange': '',
            'x-dead-letter-routing-key': mainQueue,
          },
        });
        await ch.bindQueue(retryQ, RETRY_EXCHANGE, retryQ);
      }

      await ch.consume(
        mainQueue,
        (msg) => {
          if (!msg) return;
          void this.processDelivery(ch, eventType, msg);
        },
        { noAck: false },
      );
    }

    this.reconnectAttempt = 0;
    this.logger.log(`Subscribed to ${CONSUMED_EVENT_TYPES.length} subscription event queues`);
  }

  private async processDelivery(
    ch: amqp.ConfirmChannel,
    eventType: ConsumedEventType,
    msg: amqp.ConsumeMessage,
  ): Promise<void> {
    const rawHeaders = msg.properties.headers ?? {};
    const attemptHeader = rawHeaders['x-attempt'];
    const attempt = typeof attemptHeader === 'number' && attemptHeader >= 1 ? attemptHeader : 1;

    try {
      await this.handler.handleRaw(eventType, msg.content.toString('utf8'));
      ch.ack(msg);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const isNonRetryable = err instanceof NonRetryableEventError;

      if (isNonRetryable || attempt > MAX_RETRY_ATTEMPTS) {
        await this.sendToDlq(ch, eventType, msg, attempt, reason);
        ch.ack(msg);
        return;
      }

      await this.sendToRetry(ch, eventType, msg, attempt, reason);
      ch.ack(msg);
    }
  }

  private async sendToRetry(
    ch: amqp.ConfirmChannel,
    eventType: ConsumedEventType,
    msg: amqp.ConsumeMessage,
    attempt: number,
    reason: string,
  ): Promise<void> {
    const retryRoutingKey = retryQueueNameFor(eventType, attempt);
    const nextAttempt = attempt + 1;
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        RETRY_EXCHANGE,
        retryRoutingKey,
        msg.content,
        {
          persistent: true,
          contentType: msg.properties.contentType ?? 'application/json',
          headers: {
            ...(msg.properties.headers ?? {}),
            'x-attempt': nextAttempt,
            'x-last-error': reason,
          },
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  private async sendToDlq(
    ch: amqp.ConfirmChannel,
    eventType: ConsumedEventType,
    msg: amqp.ConsumeMessage,
    attempt: number,
    reason: string,
  ): Promise<void> {
    const dlq = dlqNameFor(eventType);
    const nextCount = (this.deadLetterCounts.get(dlq) ?? 0) + 1;
    this.deadLetterCounts.set(dlq, nextCount);
    this.metrics.deadLettersTotal.inc({ event_type: eventType });

    this.logger.error(
      { dlq, attempt, dead_letter_count: nextCount, reason },
      'Dead-lettered event',
    );

    await new Promise<void>((resolve, reject) => {
      ch.publish(
        DLX_EXCHANGE,
        dlq,
        msg.content,
        {
          persistent: true,
          contentType: msg.properties.contentType ?? 'application/json',
          headers: {
            ...(msg.properties.headers ?? {}),
            'x-attempt': attempt,
            'x-dead-letter-reason': reason,
          },
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) {
      return;
    }
    this.reconnectAttempt += 1;
    const delayMs = Math.min(10_000, 500 * Math.pow(2, this.reconnectAttempt - 1));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectAndConsume().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'RabbitMQ consumer reconnect attempt failed',
        );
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
