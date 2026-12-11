import { Injectable } from '@nestjs/common';
import { HealthCheckError, HealthIndicator, HealthIndicatorResult } from '@nestjs/terminus';
import { OutboxRelayService } from '../../outbox/outbox-relay.service';

@Injectable()
export class RabbitMQHealthIndicator extends HealthIndicator {
  constructor(private readonly outboxRelay: OutboxRelayService) {
    super();
  }

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    if (process.env['DISABLE_RABBITMQ'] === 'true') {
      return this.getStatus(key, true, { mode: 'disabled' });
    }
    const connected = this.outboxRelay.isConnected();
    const result = this.getStatus(key, connected);
    if (!connected) {
      throw new HealthCheckError('RabbitMQ relay disconnected', result);
    }
    return result;
  }
}
