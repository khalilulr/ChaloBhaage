import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly httpRequestsTotal: Counter;
  readonly activeRooms: Gauge;
  readonly outboxBacklog: Gauge;
  readonly deadLettersTotal: Counter;
  readonly progressSpeedJumpsTotal: Counter;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new Counter({
      name: 'room_http_requests_total',
      help: 'Total HTTP requests processed by room-service',
      labelNames: ['method', 'route', 'status'],
      registers: [this.registry],
    });

    this.activeRooms = new Gauge({
      name: 'room_active_rooms',
      help: 'Active non-finished rooms',
      registers: [this.registry],
    });

    this.outboxBacklog = new Gauge({
      name: 'room_outbox_backlog',
      help: 'Unpublished rows currently queued in outbox',
      registers: [this.registry],
    });

    this.deadLettersTotal = new Counter({
      name: 'room_dead_letters_total',
      help: 'Total event deliveries dead-lettered by room-service',
      labelNames: ['event_type'],
      registers: [this.registry],
    });

    this.progressSpeedJumpsTotal = new Counter({
      name: 'room_progress_speed_jumps_total',
      help: 'Total progress updates rejected for exceeding 12 m/s',
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }
}
