import { Readable } from 'stream';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { configureApp } from '../../app.setup';
import { AppConfig } from '../../common/config/app.config';
import { MetricsService } from '../../common/metrics/metrics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityClient } from '../clients/activity.client';
import { RoomClient } from '../clients/room.client';
import { CARD_STORAGE, CardStorage } from '../storage/card-storage.interface';
import { CardRendererService } from './card-renderer.service';
import { PublicSharesController } from './public-shares.controller';
import { ShareRateLimitService } from './rate-limit.service';
import { SharesService } from './shares.service';

describe('PublicSharesController (HTTP headers, 410/404/200 states & HTML privacy)', () => {
  let app: INestApplication;
  let rateLimiter: ShareRateLimitService;
  const mockRecords = new Map<
    string,
    {
      id: string;
      token: string;
      owner_id: string;
      kind: string;
      status: string;
      image_key: string;
      theme_colors: Record<string, string>;
      revoked_at: Date | null;
      disabled_at: Date | null;
      expires_at: Date | null;
    }
  >();

  beforeAll(async () => {
    mockRecords.set('validTok12', {
      id: 'sh_1',
      token: 'validTok12',
      owner_id: 'u_private_owner_123',
      kind: 'run',
      status: 'active',
      image_key: 'cards/2026/12/sh_1.png',
      theme_colors: { background: '#F1EDE4', route_stroke: '#000000' },
      revoked_at: null,
      disabled_at: null,
      expires_at: null,
    });
    mockRecords.set('revokedTok', {
      id: 'sh_2',
      token: 'revokedTok',
      owner_id: 'u_private_owner_123',
      kind: 'run',
      status: 'revoked',
      image_key: 'cards/2026/12/sh_2.png',
      theme_colors: {},
      revoked_at: new Date('2026-12-10T10:00:00.000Z'),
      disabled_at: null,
      expires_at: null,
    });
    mockRecords.set('expiredTok', {
      id: 'sh_3',
      token: 'expiredTok',
      owner_id: 'u_private_owner_123',
      kind: 'run',
      status: 'active',
      image_key: 'cards/2026/12/sh_3.png',
      theme_colors: {},
      revoked_at: null,
      disabled_at: null,
      expires_at: new Date('2020-01-01T00:00:00.000Z'),
    });
    mockRecords.set('disabledTk', {
      id: 'sh_4',
      token: 'disabledTk',
      owner_id: 'u_private_owner_123',
      kind: 'run',
      status: 'disabled',
      image_key: 'cards/2026/12/sh_4.png',
      theme_colors: {},
      revoked_at: null,
      disabled_at: new Date('2026-12-11T10:00:00.000Z'),
      expires_at: null,
    });

    const prisma = {
      share: {
        findUnique: jest.fn(async ({ where }: { where: { token?: string } }) =>
          where.token ? (mockRecords.get(where.token) ?? null) : null,
        ),
      },
    } as unknown as PrismaService;

    const cardStorage: CardStorage = {
      put: jest.fn(),
      getStream: jest.fn(async () =>
        Readable.from([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]),
      ),
      delete: jest.fn(),
    };

    rateLimiter = new ShareRateLimitService();

    const moduleRef = await Test.createTestingModule({
      controllers: [PublicSharesController],
      providers: [
        SharesService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: AppConfig,
          useValue: {
            publicBaseUrl: 'http://localhost:3007',
            publicRateLimitMax: 20,
            publicRateLimitWindowMs: 60000,
          },
        },
        { provide: ActivityClient, useValue: {} },
        { provide: RoomClient, useValue: {} },
        { provide: CardRendererService, useValue: {} },
        { provide: CARD_STORAGE, useValue: cardStorage },
        { provide: MetricsService, useValue: new MetricsService() },
        { provide: ShareRateLimitService, useValue: rateLimiter },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    rateLimiter.reset();
  });

  it('returns 404 with neutral unavailable HTML and noindex for unknown tokens', async () => {
    const pageRes = await request(app.getHttpServer()).get('/s/unknown999');
    expect(pageRes.status).toBe(404);
    expect(pageRes.headers['cache-control']).toBe('private, no-store');
    expect(pageRes.headers['x-robots-tag']).toContain('noindex');
    expect(pageRes.text).toContain('This share card is no longer available.');
    expect(pageRes.text).toContain('name="robots" content="noindex, nofollow"');
    expect(pageRes.text).not.toContain('u_private_owner_123');

    const imgRes = await request(app.getHttpServer()).get('/s/unknown999/image.png');
    expect(imgRes.status).toBe(404);
    expect(imgRes.headers['cache-control']).toBe('private, no-store');
  });

  it('returns 410 with neutral unavailable HTML, noindex, and no owner confirmation for revoked/expired/disabled', async () => {
    for (const token of ['revokedTok', 'expiredTok', 'disabledTk']) {
      const pageRes = await request(app.getHttpServer()).get(`/s/${token}`);
      expect(pageRes.status).toBe(410);
      expect(pageRes.headers['cache-control']).toBe('private, no-store');
      expect(pageRes.headers['x-robots-tag']).toContain('noindex');
      expect(pageRes.text).toContain('This share card is no longer available.');
      expect(pageRes.text).toContain('name="robots" content="noindex, nofollow"');
      expect(pageRes.text).not.toContain('u_private_owner_123');

      const imgRes = await request(app.getHttpServer()).get(`/s/${token}/image.png`);
      expect(imgRes.status).toBe(410);
      expect(imgRes.body.error.code).toBe('GONE');
      expect(imgRes.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('returns Open Graph HTML without lat/lng, owner ID, or raw coords and cache headers respecting revoke', async () => {
    const res = await request(app.getHttpServer()).get('/s/validTok12');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toContain('no-cache');
    expect(res.headers['cache-control']).toContain('must-revalidate');
    expect(res.text).toContain('property="og:image"');
    expect(res.text).toContain('http://localhost:3007/s/validTok12/image.png');
    expect(res.text).not.toContain('u_private_owner_123');
    expect(res.text).not.toMatch(/\b(lat|lng|latitude|longitude)\b/i);
    expect(res.text).not.toMatch(/\d{2}\.\d{3,}/);

    const imgRes = await request(app.getHttpServer()).get('/s/validTok12/image.png');
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers['content-type']).toContain('image/png');
    expect(imgRes.headers['cache-control']).toContain('no-cache');
    expect(imgRes.headers['cache-control']).toContain('must-revalidate');
    expect(Buffer.isBuffer(imgRes.body)).toBe(true);
    expect((imgRes.body as Buffer).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('rate-limits repeated public lookups per IP with 429', async () => {
    for (let i = 0; i < 20; i++) {
      const ok = await request(app.getHttpServer())
        .get('/s/validTok12')
        .set('X-Forwarded-For', '203.0.113.7');
      expect(ok.status).toBe(200);
    }

    const blocked = await request(app.getHttpServer())
      .get('/s/validTok12')
      .set('X-Forwarded-For', '203.0.113.7');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
  });
});
