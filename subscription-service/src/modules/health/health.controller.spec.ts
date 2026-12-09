import { ServiceUnavailableException } from '@nestjs/common';
import { HealthCheckService } from '@nestjs/terminus';
import { MetricsController } from '../../common/metrics/metrics.controller';
import { MetricsService } from '../../common/metrics/metrics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { HealthController } from './health.controller';
import { RabbitMqHealthIndicator } from './rabbitmq.health';

describe('HealthController and MetricsController', () => {
  it('returns live status and ready status when Postgres and RabbitMQ are up', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    const rabbit = { isHealthy: jest.fn().mockResolvedValue({ rabbitmq: { status: 'up' } }) };
    const health = {
      check: jest.fn(async (indicators: Array<() => Promise<Record<string, unknown>>>) => {
        const details: Record<string, unknown> = {};
        for (const fn of indicators) {
          Object.assign(details, await fn());
        }
        return { status: 'ok', details };
      }),
    };

    const ctrl = new HealthController(
      health as unknown as HealthCheckService,
      prisma as unknown as PrismaService,
      rabbit as unknown as RabbitMqHealthIndicator,
    );

    expect(ctrl.live()).toEqual({ status: 'ok', service: 'subscription-service' });
    await expect(ctrl.ready()).resolves.toMatchObject({
      status: 'ok',
      details: { postgres: { status: 'up' }, rabbitmq: { status: 'up' } },
    });
  });

  it('throws 503 when Postgres or RabbitMQ is down', async () => {
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(new Error('conn refused')) };
    const rabbit = { isHealthy: jest.fn().mockResolvedValue({ rabbitmq: { status: 'down' } }) };
    const health = {
      check: jest.fn(async (indicators: Array<() => Promise<Record<string, unknown>>>) => {
        const details: Record<string, unknown> = {};
        for (const fn of indicators) {
          Object.assign(details, await fn());
        }
        return { status: 'error', details };
      }),
    };

    const ctrl = new HealthController(
      health as unknown as HealthCheckService,
      prisma as unknown as PrismaService,
      rabbit as unknown as RabbitMqHealthIndicator,
    );

    await expect(ctrl.ready()).rejects.toThrow(ServiceUnavailableException);
  });

  it('MetricsController exposes Prometheus metrics text', async () => {
    const metricsService = new MetricsService();
    const controller = new MetricsController(metricsService);
    const text = await controller.metrics();
    expect(text).toContain('subscription_http_requests_total');
    expect(text).toContain('subscriptions_expired_total');
  });
});
