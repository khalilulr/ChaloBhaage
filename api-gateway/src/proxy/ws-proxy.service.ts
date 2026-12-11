import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { randomUUID } from 'crypto';
import { IncomingMessage, Server } from 'http';
import { Socket } from 'net';
import {
  JwksVerifierService,
  VerifiedUser,
} from '../auth/jwks-verifier.service';
import { CircuitBreakerService } from '../circuit-breaker/circuit-breaker.service';
import { sendWsErrorEnvelope } from '../common/errors/envelope';
import { ErrorCode } from '../common/errors/error-codes';
import {
  AccessLogSink,
  createPinoAccessLogger,
} from '../common/logger/access-logger';
import { matchRoute } from '../config/route-matcher';
import { RateLimitService } from '../rate-limit/rate-limit.service';
import { ACCESS_LOG_SINK } from './proxy.middleware';
import { ProxyService, stripIncomingHeaders } from './proxy.service';

@Injectable()
export class WsProxyService implements OnApplicationBootstrap {
  private readonly attachedServers = new WeakSet<Server>();
  private readonly accessLog: AccessLogSink;

  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly jwksVerifier: JwksVerifierService,
    private readonly rateLimitService: RateLimitService,
    private readonly circuitBreaker: CircuitBreakerService,
    private readonly proxyService: ProxyService,
    @Optional() @Inject(ACCESS_LOG_SINK) accessLogSink?: AccessLogSink,
  ) {
    this.accessLog = accessLogSink ?? createPinoAccessLogger();
  }

  onApplicationBootstrap(): void {
    const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer() as
      Server | undefined;
    if (httpServer) {
      this.attach(httpServer);
    }
  }

  attach(server: Server): void {
    if (this.attachedServers.has(server)) {
      return;
    }
    this.attachedServers.add(server);
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket as Socket, head);
    });
  }

  async handleUpgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): Promise<void> {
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

    const logUpgrade = (status: number) => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      this.accessLog({
        method: req.method ?? 'GET',
        route: routeTemplate,
        status,
        duration_ms: Math.round(durationMs * 100) / 100,
        user_id: verifiedUser?.sub ?? null,
        trace_id: traceId,
      });
    };

    try {
      const rawUrl = req.url ?? '/';
      const route = matchRoute(req.method ?? 'GET', rawUrl, 'ws');
      if (!route) {
        sendWsErrorEnvelope(
          socket,
          404,
          'Not Found',
          ErrorCode.NOT_FOUND,
          'WebSocket route not found.',
          traceId,
        );
        logUpgrade(404);
        return;
      }
      routeTemplate = route.pattern;

      stripIncomingHeaders(req.headers);

      const parsedUrl = new URL(rawUrl, 'http://localhost');
      const queryToken = parsedUrl.searchParams.get('token')?.trim();

      if (!queryToken) {
        sendWsErrorEnvelope(
          socket,
          401,
          'Unauthorized',
          ErrorCode.UNAUTHORIZED,
          'Missing WebSocket query token.',
          traceId,
        );
        logUpgrade(401);
        return;
      }

      try {
        verifiedUser = await this.jwksVerifier.verifyToken(queryToken);
      } catch {
        sendWsErrorEnvelope(
          socket,
          401,
          'Unauthorized',
          ErrorCode.UNAUTHORIZED,
          'Invalid or expired WebSocket token.',
          traceId,
        );
        logUpgrade(401);
        return;
      }

      const clientIp = req.socket?.remoteAddress || 'unknown';
      const rlIdentifier =
        route.rateLimit.keyBy === 'user' ? verifiedUser.sub : clientIp;

      const rl = await this.rateLimitService.consume(
        route.rateLimit.bucket,
        rlIdentifier,
        route.rateLimit.limit,
        route.rateLimit.windowMs,
      );

      if (!rl.allowed) {
        sendWsErrorEnvelope(
          socket,
          429,
          'Too Many Requests',
          ErrorCode.RATE_LIMITED,
          'Rate limit exceeded. Please retry later.',
          traceId,
          { retry_after_s: rl.retryAfterSeconds },
          { 'Retry-After': String(rl.retryAfterSeconds) },
        );
        logUpgrade(429);
        return;
      }

      if (!this.circuitBreaker.canExecute(route.upstream)) {
        sendWsErrorEnvelope(
          socket,
          502,
          'Bad Gateway',
          ErrorCode.UPSTREAM_UNAVAILABLE,
          'Upstream WebSocket service unavailable (circuit open).',
          traceId,
        );
        logUpgrade(502);
        return;
      }

      this.proxyService.forwardWs(req, socket, head, {
        route,
        traceId,
        user: verifiedUser,
        onError: () => {
          this.circuitBreaker.recordFailure(route.upstream);
          logUpgrade(502);
        },
      });
      this.circuitBreaker.recordSuccess(route.upstream);
      logUpgrade(101);
    } catch {
      sendWsErrorEnvelope(
        socket,
        500,
        'Internal Server Error',
        ErrorCode.INTERNAL_ERROR,
        'Unexpected WebSocket proxy error.',
        traceId,
      );
      logUpgrade(500);
    }
  }
}
