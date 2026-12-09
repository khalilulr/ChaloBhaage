import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ClientRequest, IncomingMessage, ServerResponse } from 'http';
import httpProxy from 'http-proxy';
import { Stream } from 'stream';
import { VerifiedUser } from '../auth/jwks-verifier.service';
import { sendHttpErrorEnvelope } from '../common/errors/envelope';
import { ErrorCode } from '../common/errors/error-codes';
import { AppConfig } from '../config/app.config';
import { RouteEntry } from '../config/route-table';

export interface ProxyRequestContext {
  route: RouteEntry;
  traceId: string;
  user: VerifiedUser | null;
  aborted?: boolean;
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

export function applyGatewayHeaders(
  proxyReq: ClientRequest,
  ctx: Pick<ProxyRequestContext, 'traceId' | 'user'>,
): void {
  for (const name of proxyReq.getHeaderNames()) {
    if (isStrippedHeader(name)) {
      proxyReq.removeHeader(name);
    }
  }
  proxyReq.setHeader('X-Trace-Id', ctx.traceId);
  if (ctx.user) {
    proxyReq.setHeader('X-User-Id', ctx.user.sub);
    proxyReq.setHeader('X-User-Type', ctx.user.sub_type);
    proxyReq.setHeader('X-User-Premium', String(ctx.user.premium));
  }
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
      applyGatewayHeaders(proxyReq, ctx);
    });

    this.proxy.on('proxyRes', (proxyRes, req) => {
      const ctx = (req as RequestWithContext)[CONTEXT_KEY];
      if (!ctx) return;
      if (typeof proxyRes.statusCode === 'number') {
        ctx.onResponseStatus?.(proxyRes.statusCode);
      }
    });

    this.proxy.on('error', (_err, req, res) => {
      const ctx = (req as RequestWithContext)[CONTEXT_KEY];
      if (ctx?.aborted) {
        return;
      }
      ctx?.onError?.();
      if (res && 'writeHead' in res) {
        const serverRes = res as ServerResponse;
        const traceId = ctx?.traceId ?? '';
        sendHttpErrorEnvelope(
          serverRes,
          502,
          ErrorCode.UPSTREAM_UNAVAILABLE,
          'Upstream service unavailable.',
          traceId,
        );
      }
    });
  }

  getProxyInstance(): httpProxy {
    return this.proxy;
  }

  forwardHttp(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: ProxyRequestContext,
    bodyStream?: Stream,
  ): void {
    (req as RequestWithContext)[CONTEXT_KEY] = ctx;
    const target = this.config.getUpstreamUrl(ctx.route.upstream);
    this.proxy.web(req, res, {
      target,
      proxyTimeout: ctx.route.timeoutMs,
      ...(bodyStream ? { buffer: bodyStream } : {}),
    });
  }

  onModuleDestroy(): void {
    this.proxy.close();
  }
}
