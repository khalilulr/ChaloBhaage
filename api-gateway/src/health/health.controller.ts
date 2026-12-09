import {
  Controller,
  Get,
  HttpStatus,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { JwksVerifierService } from '../auth/jwks-verifier.service';
import { buildErrorEnvelope } from '../common/errors/envelope';
import { ErrorCode } from '../common/errors/error-codes';
import { InternalTokenGuard } from '../common/guards/internal-token.guard';
import { AppConfig } from '../config/app.config';
import { UpstreamService } from '../config/route-table';
import { RateLimitService } from '../rate-limit/rate-limit.service';

export interface UpstreamHealthStatus {
  status: 'up' | 'down';
  url: string;
  statusCode?: number;
  latencyMs: number;
  error?: string;
}

@Controller('health')
export class HealthController {
  constructor(
    private readonly config: AppConfig,
    private readonly jwksVerifier: JwksVerifierService,
    private readonly rateLimitService: RateLimitService,
  ) {}

  @Get('live')
  live() {
    return { data: { status: 'ok' }, error: null };
  }

  @Get('ready')
  async ready(@Req() req: Request, @Res() res: Response) {
    const rawTrace = req.headers['x-trace-id'];
    const traceId =
      typeof rawTrace === 'string' && rawTrace.trim().length > 0
        ? rawTrace.trim()
        : randomUUID();

    const [jwks, redis] = await Promise.all([
      this.jwksVerifier.checkReachable(),
      this.rateLimitService.checkHealth(),
    ]);

    const checks = {
      jwks: jwks.ok
        ? { status: 'up' }
        : { status: 'down', error: jwks.error ?? 'JWKS unreachable' },
      redis: redis.ok
        ? { status: 'up', mode: redis.mode }
        : {
            status: 'down',
            mode: redis.mode,
            error: redis.error ?? 'Redis unreachable',
          },
    };

    if (!jwks.ok || !redis.ok) {
      res
        .status(HttpStatus.SERVICE_UNAVAILABLE)
        .json(
          buildErrorEnvelope(
            ErrorCode.SERVICE_UNAVAILABLE,
            'Gateway dependencies are not ready.',
            traceId,
            { checks },
          ),
        );
      return;
    }

    res.status(HttpStatus.OK).json({
      data: {
        status: 'ok',
        checks,
      },
      error: null,
    });
  }

  @Get('services')
  @UseGuards(InternalTokenGuard)
  async services() {
    const upstreams = this.config.getAllUpstreamUrls();
    const entries = Object.entries(upstreams) as [UpstreamService, string][];

    const results = await Promise.all(
      entries.map(
        async ([name, baseUrl]): Promise<
          [UpstreamService, UpstreamHealthStatus]
        > => {
          const started = Date.now();
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3_000);
          timer.unref();
          try {
            const response = await fetch(`${baseUrl}/health/ready`, {
              method: 'GET',
              signal: controller.signal,
            });
            const latencyMs = Date.now() - started;
            if (response.ok) {
              return [
                name,
                {
                  status: 'up',
                  url: baseUrl,
                  statusCode: response.status,
                  latencyMs,
                },
              ];
            }
            return [
              name,
              {
                status: 'down',
                url: baseUrl,
                statusCode: response.status,
                latencyMs,
                error: `HTTP ${response.status}`,
              },
            ];
          } catch (err) {
            return [
              name,
              {
                status: 'down',
                url: baseUrl,
                latencyMs: Date.now() - started,
                error: err instanceof Error ? err.message : String(err),
              },
            ];
          } finally {
            clearTimeout(timer);
          }
        },
      ),
    );

    const servicesMap = Object.fromEntries(results) as Record<
      UpstreamService,
      UpstreamHealthStatus
    >;
    const allUp = Object.values(servicesMap).every((s) => s.status === 'up');

    return {
      data: {
        status: allUp ? 'ok' : 'degraded',
        services: servicesMap,
      },
      error: null,
    };
  }
}
