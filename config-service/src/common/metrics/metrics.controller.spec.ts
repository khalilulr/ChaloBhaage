import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

describe('MetricsController', () => {
  it('exposes Prometheus exposition text with config_service metrics', async () => {
    const service = new MetricsService();
    const controller = new MetricsController(service);
    const text = await controller.metrics();

    expect(text).toContain('config_http_requests_total');
    expect(text).toContain('config_outbox_backlog');
    expect(text).toContain('config_active_version');
  });
});
