import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

describe('MetricsController', () => {
  it('exposes prom-client wallet metrics including wallet_reconciliation_mismatches', async () => {
    const svc = new MetricsService();
    svc.reconciliationMismatches.set(2);
    const ctrl = new MetricsController(svc);
    const text = await ctrl.metrics();
    expect(text).toContain('wallet_reconciliation_mismatches 2');
    expect(text).toContain('wallet_outbox_backlog');
  });
});
