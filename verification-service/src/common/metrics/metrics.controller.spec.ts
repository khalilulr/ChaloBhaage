import { Response } from 'express';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

describe('MetricsController', () => {
  it('exposes Prometheus metrics at GET /metrics with expected default labels', async () => {
    const metricsService = new MetricsService();
    const controller = new MetricsController(metricsService);

    let capturedBody = '';
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      status: () => res,
      send: (body: string) => {
        capturedBody = body;
      },
    } as unknown as Response;

    await controller.getMetrics(res);

    expect(headers['Content-Type']).toContain('text/plain');
    expect(capturedBody).toContain('verification_assessments_total');
    expect(capturedBody).toContain('verification_open_reviews_count');
  });
});
