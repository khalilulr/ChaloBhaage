import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly outboxBacklog: Gauge;
  readonly deadLettersTotal: Counter;
  readonly deliveriesTotal: Counter;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'notification_http_requests_total',
      help: 'Total HTTP requests processed by notification-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'notification_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.deadLettersTotal = new Counter({
      name: 'notification_dead_letters_total',
      help: 'Total event deliveries dead-lettered by notification-service',
      labelNames: ['event_type'],
      registers: [this.registry],
    });

    this.deliveriesTotal = new Counter({
      name: 'notification_deliveries_total',
      help: 'Total notification delivery attempts by outcome',
      labelNames: ['kind', 'outcome'],
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
