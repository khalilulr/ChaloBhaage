import { Controller, Get } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckService,
  PrismaHealthIndicator,
  MicroserviceHealthIndicator,
} from '@nestjs/terminus';
import { Transport } from '@nestjs/microservices';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('Health')
@Controller()
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly prismaIndicator: PrismaHealthIndicator,
    private readonly microserviceIndicator: MicroserviceHealthIndicator,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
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
      () =>
        this.microserviceIndicator.pingCheck('rabbitmq', {
          transport: Transport.RMQ,
          options: {
            urls: [this.config.get<string>('app.rabbitmq.url', 'amqp://localhost:5672')],
          },
        }),
    ]);
  }
}
