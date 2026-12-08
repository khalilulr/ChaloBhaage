import { ServiceUnavailableException } from '@nestjs/common';
import { HealthCheckService } from '@nestjs/terminus';
import { PrismaService } from '../../prisma/prisma.service';
import { HealthController } from './health.controller';
import { RabbitMqHealthIndicator } from './rabbitmq.health';

describe('HealthController', () => {
  it('returns ok on /health/live and /health/ready when Postgres and RabbitMQ are healthy', async () => {
    const healthSvc = {
      check: jest.fn(async (fns: Array<() => Promise<Record<string, unknown>>>) => {
        const results = await Promise.all(fns.map((f) => f()));
        const details = Object.assign({}, ...results);
        return { status: 'ok', details };
      }),
    } as unknown as HealthCheckService;

    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
    } as unknown as PrismaService;
    const rabbit = {
      isHealthy: jest.fn().mockResolvedValue({ rabbitmq: { status: 'up' } }),
    } as unknown as RabbitMqHealthIndicator;

    const controller = new HealthController(healthSvc, prisma, rabbit);
    expect(controller.live()).toEqual({ status: 'ok', service: 'wallet-service' });
    await expect(controller.ready()).resolves.toMatchObject({ status: 'ok' });
  });

  it('throws 503 ServiceUnavailableException when Postgres is down', async () => {
    const healthSvc = {
      check: jest.fn(async (fns: Array<() => Promise<Record<string, unknown>>>) => {
        const results = await Promise.all(fns.map((f) => f()));
        const details = Object.assign({}, ...results);
        return { status: 'error', details };
      }),
    } as unknown as HealthCheckService;

    const prisma = {
      $queryRaw: jest.fn().mockRejectedValue(new Error('connection refused')),
    } as unknown as PrismaService;
    const rabbit = {
      isHealthy: jest.fn().mockResolvedValue({ rabbitmq: { status: 'up' } }),
    } as unknown as RabbitMqHealthIndicator;

    const controller = new HealthController(healthSvc, prisma, rabbit);
    await expect(controller.ready()).rejects.toThrow(ServiceUnavailableException);
  });
});
