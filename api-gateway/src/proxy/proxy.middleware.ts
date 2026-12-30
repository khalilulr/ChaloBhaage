import { Inject, Injectable, NestMiddleware, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import {
  JwksVerifierService,
  VerifiedUser,
} from '../auth/jwks-verifier.service';
import { CircuitBreakerService } from '../circuit-breaker/circuit-breaker.service';
import { AppException } from '../common/errors/app.exception';
import { sendHttpErrorEnvelope } from '../common/errors/envelope';
import { ErrorCode } from '../common/errors/error-codes';
import {
  AccessLogSink,
  createPinoAccessLogger,
} from '../common/logger/access-logger';
import { AppConfig } from '../config/app.config';
import { matchRoute } from '../config/route-matcher';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import { ProxyService, stripIncomingHeaders } from './proxy.service';

export const ACCESS_LOG_SINK = 'ACCESS_LOG_SINK';

export function resolveClientIp(req: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      const first = xff.split(',')[0].trim();
      if (first.length > 0) {
        return first;
      }
    }
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

@Injectable()
export class ProxyMiddleware implements NestMiddleware {
  private readonly accessLog: AccessLogSink;

  constructor(
    private readonly config: AppConfig,
    private readonly jwksVerifier: JwksVerifierService,
    private readonly rateLimitService: RateLimitService,
    private readonly circuitBreaker: CircuitBreakerService,
    private readonly proxyService: ProxyService,
    @Optional() @Inject(ACCESS_LOG_SINK) accessLogSink?: AccessLogSink,
  ) {
    this.accessLog = accessLogSink ?? createPinoAccessLogger();
  }

  async use(req: Request, res: Response, _next: NextFunction): Promise<void> {
    const startNs = process.hrtime.bigint();
    const rawTrace = req.headers['x-trace-id'];
    const traceId =
      typeof rawTrace === 'string' &&
      rawTrace.trim().length > 0 &&
      !/[\r\n]/.test(rawTrace)
        ? rawTrace.trim().slice(0, 128)
        : randomUUID();

    let routeTemplate = 'UNMATCHED';
    let verifiedUser: VerifiedUser | null = null;
    let logged = false;

    const writeLog = () => {
      if (logged) return;
      logged = true;
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      this.accessLog({
        method: req.method,
        route: routeTemplate,
        status: res.statusCode,
        duration_ms: Math.round(durationMs * 100) / 100,
        user_id: verifiedUser?.sub ?? null,
        trace_id: traceId,
      });
    };

    res.on('finish', writeLog);

    try {
      const route = matchRoute(req.method, req.originalUrl || req.url, 'http', {
        subscriptionsEnabled: this.config.subscriptionsEnabled,
      });
      if (!route) {
        sendHttpErrorEnvelope(
          res,
          404,
          ErrorCode.NOT_FOUND,
          'Route not found.',
          traceId,
        );
        return;
      }
      routeTemplate = route.pattern;

      stripIncomingHeaders(req.headers);

      const authHeader =
        typeof req.headers['authorization'] === 'string'
          ? req.headers['authorization']
          : undefined;

      if (route.auth === 'token') {
        if (!authHeader) {
          sendHttpErrorEnvelope(
            res,
            401,
            ErrorCode.UNAUTHORIZED,
            'Missing authorization token.',
            traceId,
          );
          return;
        }
        verifiedUser = await this.jwksVerifier.verifyBearerHeader(authHeader);
        if (!verifiedUser) {
          sendHttpErrorEnvelope(
            res,
            401,
            ErrorCode.UNAUTHORIZED,
            'Missing authorization token.',
            traceId,
          );
          return;
        }
      } else if (authHeader) {
        try {
          verifiedUser = await this.jwksVerifier.verifyBearerHeader(authHeader);
        } catch {
          verifiedUser = null;
        }
      }

      const clientIp = resolveClientIp(req, this.config.trustProxy);
      const rlIdentifier =
        route.rateLimit.keyBy === 'user' && verifiedUser
          ? verifiedUser.sub
          : clientIp;

      const rl = await this.rateLimitService.consume(
        route.rateLimit.bucket,
        rlIdentifier,
        route.rateLimit.limit,
        route.rateLimit.windowMs,
      );

      res.setHeader('X-RateLimit-Limit', String(rl.limit));
      res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
      res.setHeader(
        'X-RateLimit-Reset',
        String(Math.ceil(rl.resetAtMs / 1000)),
      );

      if (!rl.allowed) {
        sendHttpErrorEnvelope(
          res,
          429,
          ErrorCode.RATE_LIMITED,
          'Rate limit exceeded. Please retry later.',
          traceId,
          { retry_after_s: rl.retryAfterSeconds },
          { 'Retry-After': String(rl.retryAfterSeconds) },
        );
        return;
      }

      if (!this.circuitBreaker.canExecute(route.upstream)) {
        sendHttpErrorEnvelope(
          res,
          502,
          ErrorCode.UPSTREAM_UNAVAILABLE,
          'Upstream service unavailable (circuit open).',
          traceId,
        );
        return;
      }

      const contentLengthHeader = req.headers['content-length'];
      if (contentLengthHeader !== undefined) {
        const declaredLength = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredLength) &&
          declaredLength > route.maxBodyBytes
        ) {
          res.setHeader('Connection', 'close');
          sendHttpErrorEnvelope(
            res,
            413,
            ErrorCode.PAYLOAD_TOO_LARGE,
            `Request body exceeds maximum allowed size of ${route.maxBodyBytes} bytes.`,
            traceId,
            { max_bytes: route.maxBodyBytes },
          );
          return;
        }
      }

      this.proxyService.forwardHttp(req, res, {
        route,
        traceId,
        user: verifiedUser,
        onResponseStatus: (statusCode) => {
          if (statusCode >= 500) {
            this.circuitBreaker.recordFailure(route.upstream);
          } else {
            this.circuitBreaker.recordSuccess(route.upstream);
          }
        },
        onError: () => {
          this.circuitBreaker.recordFailure(route.upstream);
        },
      });
    } catch (err) {
      if (err instanceof AppException) {
        sendHttpErrorEnvelope(
          res,
          err.getStatus(),
          err.code,
          err.message,
          traceId,
          err.details,
        );
        return;
      }
      sendHttpErrorEnvelope(
        res,
        500,
        ErrorCode.INTERNAL_ERROR,
        'An unexpected error occurred.',
        traceId,
      );
    }
  }
}
