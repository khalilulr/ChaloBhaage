import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly outboxBacklog: Gauge;
  readonly deadLettersTotal: Counter;
  readonly subscriptionsExpiredTotal: Counter;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'subscription_http_requests_total',
      help: 'Total HTTP requests processed by subscription-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'subscription_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.deadLettersTotal = new Counter({
      name: 'subscription_dead_letters_total',
      help: 'Total event deliveries dead-lettered by subscription-service',
      labelNames: ['event_type'],
      registers: [this.registry],
    });

    this.subscriptionsExpiredTotal = new Counter({
      name: 'subscriptions_expired_total',
      help: 'Total subscriptions marked expired by the expiry job',
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
