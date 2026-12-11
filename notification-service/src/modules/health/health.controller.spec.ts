import { ServiceUnavailableException } from '@nestjs/common';
import { HealthCheckService } from '@nestjs/terminus';
import { PrismaService } from '../../prisma/prisma.service';
import { HealthController } from './health.controller';
import { RabbitMqHealthIndicator } from './rabbitmq.health';

describe('HealthController', () => {
  const healthCheckService = {
    check: jest.fn(async (indicators: Array<() => Promise<Record<string, unknown>>>) => {
      const details: Record<string, unknown> = {};
      for (const fn of indicators) {
        Object.assign(details, await fn());
      }
      return { status: 'ok', details };
    }),
  } as unknown as HealthCheckService;

  it('returns live status', () => {
    const controller = new HealthController(
      healthCheckService,
      {} as PrismaService,
      {} as RabbitMqHealthIndicator,
    );
    expect(controller.live()).toEqual({ status: 'ok', service: 'notification-service' });
  });

  it('returns ready when Postgres and RabbitMQ are up, and throws 503 when either is down', async () => {
    const prismaUp = {
      $queryRaw: jest.fn(async () => [{ '?column?': 1 }]),
    } as unknown as PrismaService;
    const rabbitUp = {
      isHealthy: jest.fn(async () => ({ rabbitmq: { status: 'up' } })),
    } as unknown as RabbitMqHealthIndicator;

    const okController = new HealthController(healthCheckService, prismaUp, rabbitUp);
    const res = await okController.ready();
    expect(res.details).toEqual({
      postgres: { status: 'up' },
      rabbitmq: { status: 'up' },
    });

    const prismaDown = {
      $queryRaw: jest.fn(async () => {
        throw new Error('db down');
      }),
    } as unknown as PrismaService;
    const downController = new HealthController(healthCheckService, prismaDown, rabbitUp);
    await expect(downController.ready()).rejects.toThrow(ServiceUnavailableException);
  });
});
