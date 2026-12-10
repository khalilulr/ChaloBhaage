import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { DependencyHealthResult, RabbitMqHealthIndicator } from './rabbitmq.health';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly rabbitHealth: RabbitMqHealthIndicator,
  ) {}

  @Get('live')
  @ApiOperation({ summary: 'Liveness probe' })
  @ApiResponse({ status: 200, description: 'Process is alive' })
  live() {
    return { status: 'ok', service: 'room-service' };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe (Postgres + Redis + RabbitMQ)' })
  @ApiResponse({ status: 200, description: 'Dependencies are healthy' })
  @ApiResponse({ status: 503, description: 'One or more dependencies are unhealthy' })
  async ready() {
    const checks = await Promise.all([
      (async (): Promise<DependencyHealthResult> => {
        try {
          await this.prisma.$queryRaw`SELECT 1`;
          return { postgres: { status: 'up' } };
        } catch (err) {
          return {
            postgres: {
              status: 'down',
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      })(),
      (async (): Promise<DependencyHealthResult> => {
        try {
          await this.redis.ping();
          return { redis: { status: 'up' } };
        } catch (err) {
          return {
            redis: {
              status: 'down',
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      })(),
      this.rabbitHealth.isHealthy('rabbitmq'),
    ]);

    const details: DependencyHealthResult = Object.assign({}, ...checks);
    const info: DependencyHealthResult = {};
    const error: DependencyHealthResult = {};

    for (const [key, val] of Object.entries(details)) {
      if (val.status === 'up') {
        info[key] = val;
      } else {
        error[key] = val;
      }
    }

    const anyDown = Object.keys(error).length > 0;
    const result = {
      status: anyDown ? 'error' : 'ok',
      info,
      error,
      details,
    };

    if (anyDown) {
      throw new ServiceUnavailableException(result);
    }
    return result;
  }
}
