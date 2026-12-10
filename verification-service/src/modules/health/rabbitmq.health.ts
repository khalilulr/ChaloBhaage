import { Injectable } from '@nestjs/common';
import { HealthCheckError, HealthIndicator, HealthIndicatorResult } from '@nestjs/terminus';
import * as amqp from 'amqplib';
import { AppConfig } from '../../common/config/app.config';

@Injectable()
export class RabbitMQHealthIndicator extends HealthIndicator {
  constructor(private readonly config: AppConfig) {
    super();
  }

  async isHealthy(key = 'rabbitmq'): Promise<HealthIndicatorResult> {
    if (process.env['DISABLE_RABBITMQ'] === 'true') {
      return this.getStatus(key, true, { mode: 'disabled' });
    }
    try {
      const conn = await amqp.connect(this.config.rabbitmqUrl, { timeout: 3000 });
      await conn.close();
      return this.getStatus(key, true);
    } catch (err) {
      throw new HealthCheckError(
        'RabbitMQ check failed',
        this.getStatus(key, false, {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }
}
