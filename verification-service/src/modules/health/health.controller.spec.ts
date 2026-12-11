import { HealthCheckService, PrismaHealthIndicator } from '@nestjs/terminus';
import { PrismaService } from '../../prisma/prisma.service';
import { HealthController } from './health.controller';
import { RabbitMQHealthIndicator } from './rabbitmq.health';

describe('HealthController', () => {
  it('returns status ok on live probe', () => {
    const controller = new HealthController(
      {} as HealthCheckService,
      {} as PrismaHealthIndicator,
      {} as RabbitMQHealthIndicator,
      {} as PrismaService,
    );
    expect(controller.live()).toEqual({ status: 'ok' });
  });

  it('checks both postgres and rabbitmq on ready probe', async () => {
    const pingCheck = jest.fn().mockResolvedValue({ postgres: { status: 'up' } });
    const rmqHealthy = jest.fn().mockResolvedValue({ rabbitmq: { status: 'up' } });
    const check = jest.fn(async (indicators: Array<() => Promise<unknown>>) => {
      const results = await Promise.all(indicators.map((fn) => fn()));
      return { status: 'ok', details: Object.assign({}, ...results) };
    });

    const controller = new HealthController(
      { check } as unknown as HealthCheckService,
      { pingCheck } as unknown as PrismaHealthIndicator,
      { isHealthy: rmqHealthy } as unknown as RabbitMQHealthIndicator,
      {} as PrismaService,
    );

    const res = await controller.ready();
    expect(res.status).toBe('ok');
    expect(pingCheck).toHaveBeenCalledTimes(1);
    expect(rmqHealthy).toHaveBeenCalledTimes(1);
  });
});
