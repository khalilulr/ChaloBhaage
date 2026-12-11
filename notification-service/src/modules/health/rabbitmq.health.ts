import { Injectable } from '@nestjs/common';
import { HealthIndicator, HealthIndicatorResult } from '@nestjs/terminus';
import * as amqp from 'amqplib';
import { AppConfig } from '../../common/config/app.config';

@Injectable()
export class RabbitMqHealthIndicator extends HealthIndicator {
  constructor(private readonly config: AppConfig) {
    super();
  }

  async isHealthy(key = 'rabbitmq'): Promise<HealthIndicatorResult> {
    let conn: amqp.ChannelModel | null = null;
    try {
      conn = await amqp.connect(this.config.rabbitmqUrl, { timeout: 3000 });
      return this.getStatus(key, true);
    } catch (err) {
      return this.getStatus(key, false, {
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (conn) {
        await conn.close().catch(() => undefined);
      }
    }
  }
}
