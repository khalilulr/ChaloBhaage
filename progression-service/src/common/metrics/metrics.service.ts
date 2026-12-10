import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly outboxBacklog: Gauge;
  readonly deadLettersTotal: Counter;
  readonly configVersionGauge: Gauge;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'progression_http_requests_total',
      help: 'Total HTTP requests processed by progression-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'progression_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.deadLettersTotal = new Counter({
      name: 'progression_dead_letters_total',
      help: 'Total event deliveries dead-lettered by progression-service',
      labelNames: ['event_type'],
      registers: [this.registry],
    });

    this.configVersionGauge = new Gauge({
      name: 'progression_config_version',
      help: 'Currently active progression config snapshot version',
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
