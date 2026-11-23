import { Controller, Get } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { HealthCheck, HealthCheckService, PrismaHealthIndicator } from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service';
import { RabbitMQHealthIndicator } from './indicators/rabbitmq.health';

@ApiTags('Health')
@Controller()
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly prismaIndicator: PrismaHealthIndicator,
    private readonly rabbitmqIndicator: RabbitMQHealthIndicator,
    private readonly prisma: PrismaService,
  ) {}

  /** Liveness: the process is up. */
  @Get('health/live')
  @ApiOperation({ summary: 'Liveness probe' })
  live() {
    return { data: { status: 'ok' }, error: null };
  }

  /** Readiness: Postgres and RabbitMQ are reachable. */
  @Get('health/ready')
  @HealthCheck()
  @ApiOperation({ summary: 'Readiness probe' })
  ready() {
    return this.health.check([
      () => this.prismaIndicator.pingCheck('postgres', this.prisma),
      () => this.rabbitmqIndicator.isHealthy('rabbitmq'),
    ]);
  }
}
