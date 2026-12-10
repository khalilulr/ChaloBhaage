import { Injectable } from '@nestjs/common';
import * as amqp from 'amqplib';
import { AppConfig } from '../../common/config/app.config';

export interface DependencyHealthResult {
  [key: string]: {
    status: 'up' | 'down';
    message?: string;
  };
}

@Injectable()
export class RabbitMqHealthIndicator {
  constructor(private readonly config: AppConfig) {}

  async isHealthy(key = 'rabbitmq'): Promise<DependencyHealthResult> {
    let conn: amqp.ChannelModel | null = null;
    try {
      conn = await amqp.connect(this.config.rabbitmqUrl, { timeout: 3000 });
      return { [key]: { status: 'up' } };
    } catch (err) {
      return {
        [key]: {
          status: 'down',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    } finally {
      if (conn) {
        await conn.close().catch(() => undefined);
      }
    }
  }
}
