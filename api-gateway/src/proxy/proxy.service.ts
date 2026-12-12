import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ClientRequest, IncomingMessage, ServerResponse } from 'http';
import httpProxy from 'http-proxy';
import { Socket } from 'net';
import { Transform } from 'stream';
import { VerifiedUser } from '../auth/jwks-verifier.service';
import {
  sendHttpErrorEnvelope,
  sendWsErrorEnvelope,
} from '../common/errors/envelope';
import { ErrorCode } from '../common/errors/error-codes';
import { AppConfig } from '../config/app.config';
import { RouteEntry } from '../config/route-table';

export interface ProxyRequestContext {
  route: RouteEntry;
  traceId: string;
  user: VerifiedUser | null;
  aborted?: boolean;
  timedOut?: boolean;
  proxyReq?: ClientRequest;
  timeoutTimer?: NodeJS.Timeout;
  onResponseStatus?: (statusCode: number) => void;
  onError?: () => void;
}

const CONTEXT_KEY = Symbol('proxyRequestContext');

type RequestWithContext = IncomingMessage & {
  [CONTEXT_KEY]?: ProxyRequestContext;
};

const STRIPPED_EXACT_HEADERS = new Set(['x-internal-token']);

export function isStrippedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('x-user-') ||
    lower.startsWith('x-admin-') ||
    STRIPPED_EXACT_HEADERS.has(lower)
  );
}

export function stripIncomingHeaders(
  headers: IncomingMessage['headers'],
): void {
  for (const key of Object.keys(headers)) {
    if (isStrippedHeader(key)) {
      delete headers[key];
    }
  }
}

export function applyGatewayHeadersToIncoming(
  headers: IncomingMessage['headers'],
  ctx: Pick<ProxyRequestContext, 'traceId' | 'user'>,
): void {
  stripIncomingHeaders(headers);
  headers['x-trace-id'] = ctx.traceId;
  if (ctx.user) {
    headers['x-user-id'] = ctx.user.sub;
    headers['x-user-type'] = ctx.user.sub_type;
    headers['x-user-premium'] = String(ctx.user.premium);
  }
}

export function createByteCountingStream(
  maxBytes: number,
  onExceeded: () => void,
): Transform {
  let totalBytes = 0;
  let exceeded = false;

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (exceeded) {
        callback();
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        exceeded = true;
        onExceeded();
        callback();
        return;
      }
      callback(null, chunk);
    },
  });
}

@Injectable()
export class ProxyService implements OnModuleDestroy {
  private readonly proxy: httpProxy;

  constructor(private readonly config: AppConfig) {
    this.proxy = httpProxy.createProxyServer({
      xfwd: false,
      ws: true,
      changeOrigin: false,
      preserveHeaderKeyCase: true,
    });

    this.proxy.on('proxyReq', (proxyReq, req) => {
      const ctx = (req as RequestWithContext)[CONTEXT_KEY];
      if (!ctx) return;
      ctx.proxyReq = proxyReq;
    });

    this.proxy.on('proxyRes', (proxyRes, req) => {
      const ctx = (req as RequestWithContext)[CONTEXT_KEY];
      if (!ctx) return;
      if (typeof proxyRes.statusCode === 'number') {
        ctx.onResponseStatus?.(proxyRes.statusCode);
      }
      proxyRes.on('end', () => {
        if (ctx.timeoutTimer) {
          clearTimeout(ctx.timeoutTimer);
          ctx.timeoutTimer = undefined;
        }
      });
    });

    this.proxy.on('error', (err, req, res) => {
      const ctx = (req as RequestWithContext)[CONTEXT_KEY];
      if (ctx?.timeoutTimer) {
        clearTimeout(ctx.timeoutTimer);
        ctx.timeoutTimer = undefined;
      }
      if (ctx?.aborted) {
        return;
      }
      ctx?.onError?.();
      if (res && 'writeHead' in res) {
        const serverRes = res as ServerResponse;
        const traceId = ctx?.traceId ?? '';
        const errCode = (err as NodeJS.ErrnoException)?.code;
        if (errCode === 'ETIMEDOUT' || errCode === 'ESOCKETTIMEDOUT') {
          sendHttpErrorEnvelope(
            serverRes,
            504,
            ErrorCode.UPSTREAM_TIMEOUT,
            'Upstream request timed out.',
            traceId,
          );
          return;
        }
        sendHttpErrorEnvelope(
          serverRes,
          502,
          ErrorCode.UPSTREAM_UNAVAILABLE,
          'Upstream service unavailable.',
          traceId,
        );
      } else if (res && 'writable' in res) {
        const socket = res as unknown as Socket;
        const traceId = ctx?.traceId ?? '';
        sendWsErrorEnvelope(
          socket,
          502,
          'Bad Gateway',
          ErrorCode.UPSTREAM_UNAVAILABLE,
          'Upstream WebSocket service unavailable.',
          traceId,
        );
      }
    });
  }

  getProxyInstance(): httpProxy {
    return this.proxy;
  }

  forwardWs(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    ctx: ProxyRequestContext,
  ): void {
    (req as RequestWithContext)[CONTEXT_KEY] = ctx;
    applyGatewayHeadersToIncoming(req.headers, ctx);
    const target = this.config.getUpstreamUrl(ctx.route.upstream);
    this.proxy.ws(req, socket, head, { target });
  }

  forwardHttp(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: ProxyRequestContext,
  ): void {
    (req as RequestWithContext)[CONTEXT_KEY] = ctx;
    const originalUrl = (req as IncomingMessage & { originalUrl?: string })
      .originalUrl;
    if (originalUrl) {
      req.url = originalUrl;
    }
    applyGatewayHeadersToIncoming(req.headers, ctx);
    const target = this.config.getUpstreamUrl(ctx.route.upstream);
    const timeoutMs =
      this.config.upstreamTimeoutOverrideMs ?? ctx.route.timeoutMs;

    const clearTimer = () => {
      if (ctx.timeoutTimer) {
        clearTimeout(ctx.timeoutTimer);
        ctx.timeoutTimer = undefined;
      }
    };

    res.once('finish', clearTimer);
    res.once('close', clearTimer);
    req.once('aborted', () => {
      ctx.aborted = true;
      clearTimer();
      ctx.proxyReq?.destroy();
    });

    ctx.timeoutTimer = setTimeout(() => {
      if (ctx.aborted || res.headersSent || res.writableEnded) {
        return;
      }
      ctx.aborted = true;
      ctx.timedOut = true;
      ctx.proxyReq?.destroy();
      ctx.onError?.();
      sendHttpErrorEnvelope(
        res,
        504,
        ErrorCode.UPSTREAM_TIMEOUT,
        'Upstream request timed out.',
        ctx.traceId,
      );
    }, timeoutMs);
    ctx.timeoutTimer.unref();

    let bodyStream: Transform | undefined;
    const method = (req.method ?? 'GET').toUpperCase();
    const hasNoBodyMethod = method === 'GET' || method === 'HEAD';

    if (!hasNoBodyMethod) {
      bodyStream = createByteCountingStream(ctx.route.maxBodyBytes, () => {
        if (ctx.aborted) return;
        ctx.aborted = true;
        clearTimer();
        req.unpipe(bodyStream);
        req.pause();
        ctx.proxyReq?.destroy();
        bodyStream?.destroy();
        if (!res.headersSent && !res.writableEnded) {
          res.setHeader('Connection', 'close');
          sendHttpErrorEnvelope(
            res,
            413,
            ErrorCode.PAYLOAD_TOO_LARGE,
            `Request body exceeds maximum allowed size of ${ctx.route.maxBodyBytes} bytes.`,
            ctx.traceId,
            { max_bytes: ctx.route.maxBodyBytes },
          );
        }
      });
      bodyStream.on('error', () => {
        // Handled via onExceeded / abort path
      });
    }

    this.proxy.web(req, res, {
      target,
      proxyTimeout: timeoutMs,
      ...(bodyStream ? { buffer: bodyStream } : {}),
    });

    if (bodyStream && !ctx.aborted) {
      req.pipe(bodyStream);
    }
  }

  onModuleDestroy(): void {
    this.proxy.close();
  }
}
