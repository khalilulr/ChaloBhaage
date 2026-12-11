import * as http from 'http';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../common/config/app.config';
import { AppException } from '../common/errors/app.exception';
import { ErrorCode } from '../common/errors/error-codes';
import { AuthenticatedAdmin } from '../common/types/admin.types';
import { DownstreamClient } from './downstream.client';

describe('DownstreamClient', () => {
  let server: http.Server;
  let baseUrl: string;
  let lastHeaders: http.IncomingHttpHeaders = {};
  let lastBody = '';
  let handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

  const admin: AuthenticatedAdmin = {
    id: 'adm_01TOKEN',
    email: 'support@chalobhaage.local',
    role: 'support',
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      lastHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastBody = Buffer.concat(chunks).toString('utf8');
        handler(req, res, lastBody);
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeClient(timeoutMs = 10000): DownstreamClient {
    const vals: Record<string, string> = {
      WALLET_URL: baseUrl,
      WALLET_TOKEN: 'wallet-secret-token',
      VERIFICATION_URL: 'http://127.0.0.1:1',
      VERIFICATION_TOKEN: 'ver-secret',
      DOWNSTREAM_TIMEOUT_MS: String(timeoutMs),
    };
    const cfg = {
      get: <T>(k: string, d?: T): T =>
        vals[k] !== undefined ? (vals[k] as unknown as T) : (d as T),
    } as unknown as ConfigService;
    return new DownstreamClient(new AppConfig(cfg));
  }

  it('sends service X-Internal-Token, X-Admin-Id, X-Admin-Role and unwraps data envelope', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { balance: 120 }, error: null }));
    };

    const client = makeClient();
    const res = await client.request<{ balance: number }>({
      service: 'wallet',
      method: 'POST',
      path: '/admin/wallets/u_1/adjust',
      admin,
      body: { delta: 20, note: 'bonus fix' },
      traceId: 'tr_9',
    });

    expect(res).toEqual({ balance: 120 });
    expect(lastHeaders['x-internal-token']).toBe('wallet-secret-token');
    expect(lastHeaders['x-admin-id']).toBe('adm_01TOKEN');
    expect(lastHeaders['x-admin-role']).toBe('support');
    expect(lastHeaders['x-trace-id']).toBe('tr_9');
    expect(JSON.parse(lastBody)).toEqual({ delta: 20, note: 'bonus fix' });
  });

  it('passes through downstream error status, code, message, and details', async () => {
    handler = (_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: null,
          error: {
            code: 'ADMIN_ROLE_REQUIRED',
            message: 'Adjustments above 500 require super_admin role.',
            details: { max: 500 },
            trace_id: 'tr_down',
          },
        }),
      );
    };

    const client = makeClient();
    await expect(
      client.request({
        service: 'wallet',
        method: 'POST',
        path: '/admin/wallets/u_1/adjust',
        admin,
        body: { delta: 1000, note: 'too big' },
      }),
    ).rejects.toMatchObject({
      code: 'ADMIN_ROLE_REQUIRED',
      message: 'Adjustments above 500 require super_admin role.',
      details: { max: 500 },
    });
  });

  it('returns 502 UPSTREAM_UNAVAILABLE on timeout and connection error', async () => {
    handler = (_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 300);
    };

    const fastTimeoutClient = makeClient(60);
    try {
      await fastTimeoutClient.request({
        service: 'wallet',
        method: 'GET',
        path: '/admin/wallets/u_1',
        admin,
      });
      fail('expected timeout error');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).getStatus()).toBe(502);
      expect((err as AppException).code).toBe(ErrorCode.UPSTREAM_UNAVAILABLE);
    }

    try {
      await fastTimeoutClient.request({
        service: 'verification',
        method: 'GET',
        path: '/internal/reviews',
        admin,
      });
      fail('expected connection error');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).getStatus()).toBe(502);
      expect((err as AppException).code).toBe(ErrorCode.UPSTREAM_UNAVAILABLE);
    }
  });
});
