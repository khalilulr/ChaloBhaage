import { Inject, Injectable, NestMiddleware, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import {
  JwksVerifierService,
  VerifiedUser,
} from '../auth/jwks-verifier.service';
import { AppException } from '../common/errors/app.exception';
import { sendHttpErrorEnvelope } from '../common/errors/envelope';
import { ErrorCode } from '../common/errors/error-codes';
import {
  AccessLogSink,
  createPinoAccessLogger,
} from '../common/logger/access-logger';
import { matchRoute } from '../config/route-matcher';
import { ProxyService } from './proxy.service';

export const ACCESS_LOG_SINK = 'ACCESS_LOG_SINK';

@Injectable()
export class ProxyMiddleware implements NestMiddleware {
  private readonly accessLog: AccessLogSink;

  constructor(
    private readonly jwksVerifier: JwksVerifierService,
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
      const route = matchRoute(req.method, req.originalUrl || req.url, 'http');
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

      // Always strip sensitive identity/internal/admin headers before auth or proxying
      for (const key of Object.keys(req.headers)) {
        const lower = key.toLowerCase();
        if (
          lower.startsWith('x-user-') ||
          lower.startsWith('x-admin-') ||
          lower === 'x-internal-token'
        ) {
          delete req.headers[key];
        }
      }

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
        // Public route: validate if present, ignore if invalid/malformed
        try {
          verifiedUser = await this.jwksVerifier.verifyBearerHeader(authHeader);
        } catch {
          verifiedUser = null;
        }
      }

      this.proxyService.forwardHttp(req, res, {
        route,
        traceId,
        user: verifiedUser,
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
