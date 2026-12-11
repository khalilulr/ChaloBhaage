import { ServiceUnavailableException } from '@nestjs/common';
import { HealthCheckService } from '@nestjs/terminus';
import { PrismaService } from '../../prisma/prisma.service';
import { HealthController } from './health.controller';
import { RabbitMqHealthIndicator } from './rabbitmq.health';

describe('HealthController', () => {
  it('live returns ok for config-service', () => {
    const controller = new HealthController(
      {} as HealthCheckService,
      {} as PrismaService,
      {} as RabbitMqHealthIndicator,
    );
    expect(controller.live()).toEqual({ status: 'ok', service: 'config-service' });
  });

  it('ready returns 200 when Postgres and RabbitMQ are up, and throws 503 when a dependency is down', async () => {
    const healthSvc = {
      check: jest.fn(async (indicators: Array<() => Promise<unknown>>) => {
        const results = await Promise.all(indicators.map((fn) => fn()));
        const details = Object.assign({}, ...results);
        return { status: 'ok', details };
      }),
    } as unknown as HealthCheckService;

    const prismaOk = {
      $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
    } as unknown as PrismaService;
    const rabbitOk = {
      isHealthy: jest.fn().mockResolvedValue({ rabbitmq: { status: 'up' } }),
    } as unknown as RabbitMqHealthIndicator;

    const okController = new HealthController(healthSvc, prismaOk, rabbitOk);
    await expect(okController.ready()).resolves.toMatchObject({
      details: { postgres: { status: 'up' }, rabbitmq: { status: 'up' } },
    });

    const rabbitDown = {
      isHealthy: jest.fn().mockResolvedValue({ rabbitmq: { status: 'down', message: 'closed' } }),
    } as unknown as RabbitMqHealthIndicator;
    const downController = new HealthController(healthSvc, prismaOk, rabbitDown);
    await expect(downController.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
