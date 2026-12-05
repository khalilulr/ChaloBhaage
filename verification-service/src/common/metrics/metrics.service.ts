import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

@Injectable()
export class MetricsService {
  readonly registry = new Registry();
  readonly assessmentsTotal: Counter<'verdict' | 'risk_level'>;
  readonly analysisDurationSeconds: Histogram<'activity_type'>;
  readonly openReviewsCount: Gauge<string>;
  readonly oldestOpenReviewAgeSeconds: Gauge<string>;

  constructor() {
    this.registry.setDefaultLabels({ service: 'verification-service' });
    collectDefaultMetrics({ register: this.registry });

    this.assessmentsTotal = new Counter({
      name: 'verification_assessments_total',
      help: 'Total completed risk assessments partitioned by verdict and risk level',
      labelNames: ['verdict', 'risk_level'],
      registers: [this.registry],
    });

    this.analysisDurationSeconds = new Histogram({
      name: 'verification_analysis_duration_seconds',
      help: 'Risk engine analysis duration in seconds',
      labelNames: ['activity_type'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [this.registry],
    });

    this.openReviewsCount = new Gauge({
      name: 'verification_open_reviews_count',
      help: 'Current number of assessments waiting for human review',
      registers: [this.registry],
    });

    this.oldestOpenReviewAgeSeconds = new Gauge({
      name: 'verification_oldest_open_review_age_seconds',
      help: 'Age in seconds of the oldest open review',
      registers: [this.registry],
    });
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  async scrape(): Promise<string> {
    return this.registry.metrics();
  }
}
