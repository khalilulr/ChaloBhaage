import * as http from 'http';
import * as https from 'https';
import { Injectable } from '@nestjs/common';
import { AppConfig } from '../common/config/app.config';
import { AppException } from '../common/errors/app.exception';
import { ErrorCode } from '../common/errors/error-codes';
import { AuthenticatedAdmin } from '../common/types/admin.types';

export type DownstreamServiceName =
  'verification' | 'wallet' | 'config' | 'subscription' | 'progression' | 'activity';

export interface DownstreamRequestOptions {
  service: DownstreamServiceName;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  admin: AuthenticatedAdmin;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  traceId?: string;
  idempotencyKey?: string;
  timeoutMs?: number;
}

export interface DownstreamBufferOptions {
  service: DownstreamServiceName;
  path: string;
  admin: AuthenticatedAdmin;
  traceId?: string;
  timeoutMs?: number;
  maxBytes: number;
}

@Injectable()
export class DownstreamClient {
  constructor(private readonly config: AppConfig) {}

  async request<T = unknown>(options: DownstreamRequestOptions): Promise<T> {
    const { baseUrl, token } = this.resolveTarget(options.service);
    if (!baseUrl || !token) {
      throw AppException.upstreamUnavailable(
        options.service,
        `${options.service} downstream URL or token is not configured`,
      );
    }

    const url = buildUrl(baseUrl, options.path, options.query);
    const hasBody = options.body !== undefined;
    const headers = this.buildHeaders(token, options.admin, {
      hasBody,
      traceId: options.traceId,
      idempotencyKey: options.idempotencyKey,
    });

    const timeoutMs = options.timeoutMs ?? this.config.downstreamTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res: Response;
    try {
      res = await fetch(url, {
        method: options.method,
        headers,
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      throw AppException.upstreamUnavailable(
        options.service,
        isAbort
          ? `${options.service} request timed out after ${timeoutMs}ms`
          : `${options.service} service unreachable`,
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    if (!res.ok) {
      throw buildPassthroughException(options.service, res.status, rawText);
    }

    if (res.status === 204 || rawText.trim().length === 0) {
      return undefined as T;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return rawText as unknown as T;
    }

    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'data' in parsed &&
      'error' in parsed &&
      (parsed as Record<string, unknown>)['error'] === null
    ) {
      return (parsed as Record<string, unknown>)['data'] as T;
    }

    return parsed as T;
  }

  /**
   * Streams a binary/gzipped response while enforcing a strict compressed download byte cap
   * without Node fetch's transparent decompression masking the wire byte size.
   */
  async requestBuffer(options: DownstreamBufferOptions): Promise<Buffer> {
    const { baseUrl, token } = this.resolveTarget(options.service);
    if (!baseUrl || !token) {
      throw AppException.upstreamUnavailable(
        options.service,
        `${options.service} downstream URL or token is not configured`,
      );
    }

    const targetUrl = new URL(buildUrl(baseUrl, options.path));
    const timeoutMs = options.timeoutMs ?? this.config.downstreamTimeoutMs;
    const headers = this.buildHeaders(token, options.admin, { traceId: options.traceId });
    headers['Accept-Encoding'] = 'identity';

    const transport = targetUrl.protocol === 'https:' ? https : http;

    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, buf?: Buffer) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(buf ?? Buffer.alloc(0));
      };

      const req = transport.request(
        targetUrl,
        {
          method: 'GET',
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 500;
          const contentLengthHeader = res.headers['content-length'];
          const declaredLen =
            typeof contentLengthHeader === 'string' ? Number(contentLengthHeader) : NaN;
          if (
            status >= 200 &&
            status < 300 &&
            Number.isFinite(declaredLen) &&
            declaredLen > options.maxBytes
          ) {
            res.destroy();
            req.destroy();
            done(
              new AppException(
                ErrorCode.TRACK_TOO_LARGE,
                `Downloaded track exceeds limit of ${options.maxBytes} bytes`,
              ),
            );
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (status >= 200 && status < 300 && totalBytes > options.maxBytes) {
              res.destroy();
              req.destroy();
              done(
                new AppException(
                  ErrorCode.TRACK_TOO_LARGE,
                  `Downloaded track exceeds limit of ${options.maxBytes} bytes`,
                ),
              );
              return;
            }
            if (status < 200 || status >= 300) {
              if (totalBytes <= 64 * 1024) {
                chunks.push(chunk);
              }
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            const body = Buffer.concat(chunks);
            if (status < 200 || status >= 300) {
              done(buildPassthroughException(options.service, status, body.toString('utf8')));
              return;
            }
            done(null, body);
          });

          res.on('error', () => {
            done(AppException.upstreamUnavailable(options.service));
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy();
        done(
          AppException.upstreamUnavailable(
            options.service,
            `${options.service} request timed out after ${timeoutMs}ms`,
          ),
        );
      });

      req.on('error', () => {
        done(AppException.upstreamUnavailable(options.service));
      });

      req.end();
    });
  }

  buildHeaders(
    internalToken: string,
    admin: AuthenticatedAdmin,
    extra: { hasBody?: boolean; traceId?: string; idempotencyKey?: string } = {},
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Internal-Token': internalToken,
      'X-Admin-Id': admin.id,
      'X-Admin-Role': admin.role,
    };
    if (extra.hasBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (extra.traceId) {
      headers['X-Trace-Id'] = extra.traceId;
    }
    if (extra.idempotencyKey) {
      headers['Idempotency-Key'] = extra.idempotencyKey;
    }
    return headers;
  }

  private resolveTarget(service: DownstreamServiceName): { baseUrl: string; token: string } {
    switch (service) {
      case 'verification':
        return { baseUrl: this.config.verificationUrl, token: this.config.verificationToken };
      case 'wallet':
        return { baseUrl: this.config.walletUrl, token: this.config.walletToken };
      case 'config':
        return { baseUrl: this.config.configUrl, token: this.config.configToken };
      case 'subscription':
        return { baseUrl: this.config.subscriptionUrl, token: this.config.subscriptionToken };
      case 'progression':
        return { baseUrl: this.config.progressionUrl, token: this.config.progressionToken };
      case 'activity':
        return { baseUrl: this.config.activityUrl, token: this.config.activityToken };
    }
  }
}

function buildUrl(
  baseUrl: string,
  reqPath: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  const base = baseUrl.replace(/\/+$/, '');
  const cleanPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
  const url = new URL(`${base}${cleanPath}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}

function buildPassthroughException(
  service: DownstreamServiceName,
  status: number,
  rawText: string,
): AppException {
  if (rawText.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const nested =
        parsed['error'] && typeof parsed['error'] === 'object'
          ? (parsed['error'] as Record<string, unknown>)
          : parsed;
      const code =
        typeof nested['code'] === 'string' && nested['code'].length > 0
          ? nested['code']
          : `HTTP_${status}`;
      const message =
        typeof nested['message'] === 'string' && nested['message'].length > 0
          ? nested['message']
          : `${service} returned HTTP ${status}`;
      const details = 'details' in nested ? nested['details'] : null;
      return new AppException(code, message, details, status);
    } catch {
      return new AppException(`HTTP_${status}`, rawText.slice(0, 500), null, status);
    }
  }
  return new AppException(`HTTP_${status}`, `${service} returned HTTP ${status}`, null, status);
}
