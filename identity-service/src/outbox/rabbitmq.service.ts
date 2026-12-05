import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';

export const CHALOBHAAGE_EXCHANGE = 'chalobhaage.events';

interface SubscriptionEntry {
  routingKey: string;
  queueName: string;
  handler: (content: string, ack: () => void, nack: (requeue?: boolean) => void) => Promise<void>;
}

@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMQService.name);
  private connection: amqp.ChannelModel | null = null;
  private channel: amqp.Channel | null = null;
  private isConnecting = false;
  private destroyed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly url: string;
  private readonly subscriptions: SubscriptionEntry[] = [];

  constructor(private readonly config: ConfigService) {
    this.url = this.config.get<string>('app.rabbitmq.url', 'amqp://localhost:5672');
  }

  async onModuleInit() {
    this.destroyed = false;
    await this.connect();
  }

  async onModuleDestroy() {
    await this.close();
  }

  private async connect(): Promise<void> {
    if (this.destroyed || this.connection || this.isConnecting) return;
    this.isConnecting = true;

    try {
      const conn = await amqp.connect(this.url);
      const ch = await conn.createChannel();

      // Assert topic exchange
      await ch.assertExchange(CHALOBHAAGE_EXCHANGE, 'topic', {
        durable: true,
      });

      conn.on('error', (err) => {
        if (!this.destroyed) {
          this.logger.error(`RabbitMQ connection error: ${err.message}`);
          this.reconnect();
        }
      });

      conn.on('close', () => {
        if (!this.destroyed) {
          this.logger.warn('RabbitMQ connection closed. Reconnecting...');
          this.reconnect();
        }
      });

      this.connection = conn;
      this.channel = ch;
      this.logger.log('Connected to RabbitMQ and asserted exchange chalobhaage.events');

      for (const sub of this.subscriptions) {
        await this.bindAndConsume(sub);
      }
    } catch (err: unknown) {
      if (!this.destroyed) {
        this.logger.error(
          `Failed to connect to RabbitMQ at ${this.url}: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.reconnect();
      }
    } finally {
      this.isConnecting = false;
    }
  }

  private reconnect(): void {
    this.connection = null;
    this.channel = null;
    if (this.destroyed || this.reconnectTimer) {
      return;
    }
    const delayMs = this.config.get<number>('app.rabbitmq.reconnectDelayMs', 1000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.destroyed) {
        this.connect().catch((e) => this.logger.error(`RabbitMQ reconnect failed: ${e.message}`));
      }
    }, delayMs);
    this.reconnectTimer.unref();
  }

  /**
   * Publishes message to chalobhaage.events topic exchange.
   */
  async publish(routingKey: string, message: Buffer): Promise<boolean> {
    if (!this.channel) {
      throw new Error('RabbitMQ channel is not available');
    }
    return this.channel.publish(CHALOBHAAGE_EXCHANGE, routingKey, message, {
      persistent: true,
    });
  }

  /**
   * Subscribes a queue with routing key to chalobhaage.events exchange.
   */
  async subscribe(
    routingKey: string,
    queueName: string,
    handler: (content: string, ack: () => void, nack: (requeue?: boolean) => void) => Promise<void>,
  ): Promise<void> {
    const entry: SubscriptionEntry = { routingKey, queueName, handler };
    if (!this.subscriptions.some((s) => s.queueName === queueName)) {
      this.subscriptions.push(entry);
    }

    if (!this.channel) {
      await this.connect();
    }

    if (!this.channel) {
      this.logger.warn(`Cannot subscribe to ${routingKey}: channel not ready, will retry later`);
      return;
    }

    await this.bindAndConsume(entry);
  }

  private async bindAndConsume(entry: SubscriptionEntry): Promise<void> {
    if (!this.channel) return;
    const { routingKey, queueName, handler } = entry;

    await this.channel.assertQueue(queueName, { durable: true });
    await this.channel.bindQueue(queueName, CHALOBHAAGE_EXCHANGE, routingKey);

    await this.channel.consume(queueName, async (msg) => {
      if (!msg) return;

      const ack = () => {
        try {
          this.channel?.ack(msg);
        } catch (e: unknown) {
          this.logger.error(`Error acking message: ${e instanceof Error ? e.message : String(e)}`);
        }
      };

      const nack = (requeue = false) => {
        try {
          this.channel?.nack(msg, false, requeue);
        } catch (e: unknown) {
          this.logger.error(`Error nacking message: ${e instanceof Error ? e.message : String(e)}`);
        }
      };

      try {
        await handler(msg.content.toString(), ack, nack);
      } catch (err: unknown) {
        this.logger.error(
          `Unhandled error in consumer for ${routingKey}: ${err instanceof Error ? err.message : String(err)}`,
        );
        nack(true);
      }
    });
  }

  async close(): Promise<void> {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      if (this.channel) {
        await this.channel.close();
      }
      if (this.connection) {
        await this.connection.close();
      }
    } catch {
      // Ignored during shutdown
    } finally {
      this.channel = null;
      this.connection = null;
    }
  }

  isConnected(): boolean {
    return this.connection !== null && this.channel !== null;
  }
}
