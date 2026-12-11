import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { HealthCheckService } from '@nestjs/terminus';
import { PrismaService } from '../../prisma/prisma.service';
import { RabbitMqHealthIndicator } from './rabbitmq.health';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly prisma: PrismaService,
    private readonly rabbitHealth: RabbitMqHealthIndicator,
  ) {}

  @Get('live')
  @ApiOperation({ summary: 'Liveness probe' })
  @ApiResponse({ status: 200, description: 'Process is alive' })
  live() {
    return { status: 'ok', service: 'notification-service' };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe (Postgres + RabbitMQ)' })
  @ApiResponse({ status: 200, description: 'Dependencies are healthy' })
  @ApiResponse({ status: 503, description: 'One or more dependencies are unhealthy' })
  async ready() {
    const result = await this.health.check([
      async () => {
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
      },
      async () => this.rabbitHealth.isHealthy('rabbitmq'),
    ]);

    const details = result.details ?? {};
    const anyDown = Object.values(details).some(
      (d) => (d as { status?: string }).status === 'down',
    );
    if (anyDown) {
      throw new ServiceUnavailableException(result);
    }
    return result;
  }
}
