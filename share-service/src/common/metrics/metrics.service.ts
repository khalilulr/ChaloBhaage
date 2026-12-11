import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly sharesCreatedTotal: Counter;
  readonly sharesRevokedTotal: Counter;
  readonly outboxBacklog: Gauge;
  readonly deadLettersTotal: Counter;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'share_http_requests_total',
      help: 'Total HTTP requests processed by share-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.sharesCreatedTotal = new Counter({
      name: 'share_cards_created_total',
      help: 'Total share cards created by kind',
      labelNames: ['kind'],
      registers: [this.registry],
    });

    this.sharesRevokedTotal = new Counter({
      name: 'share_cards_revoked_total',
      help: 'Total share cards revoked',
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'share_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.deadLettersTotal = new Counter({
      name: 'share_dead_letters_total',
      help: 'Total event deliveries dead-lettered by share-service',
      labelNames: ['event_type'],
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
