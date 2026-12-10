import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly outboxBacklog: Gauge;
  readonly activeConfigVersion: Gauge;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'config_http_requests_total',
      help: 'Total HTTP requests processed by config-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'config_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.activeConfigVersion = new Gauge({
      name: 'config_active_version',
      help: 'Currently active effective config version',
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
