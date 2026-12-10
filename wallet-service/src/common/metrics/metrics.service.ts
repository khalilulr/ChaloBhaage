import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly reconciliationMismatches: Gauge;
  readonly outboxBacklog: Gauge;
  readonly deadLettersTotal: Counter;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'wallet_http_requests_total',
      help: 'Total HTTP requests processed by wallet-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.reconciliationMismatches = new Gauge({
      name: 'wallet_reconciliation_mismatches',
      help: 'Number of balance vs ledger sum mismatches found in latest reconciliation run',
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'wallet_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.deadLettersTotal = new Counter({
      name: 'wallet_dead_letters_total',
      help: 'Total event deliveries dead-lettered by wallet-service',
      labelNames: ['event_type'],
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
