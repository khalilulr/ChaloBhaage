import { Readable } from 'stream';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { configureApp } from '../../app.setup';
import { AppConfig } from '../../common/config/app.config';
import { ErrorCode } from '../../common/errors/error-codes';
import { MetricsService } from '../../common/metrics/metrics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityClient } from '../clients/activity.client';
import { RoomClient } from '../clients/room.client';
import { CARD_STORAGE, CardStorage } from '../storage/card-storage.interface';
import { CardRendererService } from './card-renderer.service';
import { PublicSharesController } from './public-shares.controller';
import { SharesService } from './shares.service';

describe('PublicSharesController (HTTP headers & HTML privacy)', () => {
  let app: INestApplication;
  const mockRecords = new Map<
    string,
    { id: string; token: string; kind: string; image_key: string; revoked_at: Date | null }
  >();

  beforeAll(async () => {
    mockRecords.set('validTok12', {
      id: 'sh_1',
      token: 'validTok12',
      kind: 'run',
      image_key: 'cards/2026/12/sh_1.png',
      revoked_at: null,
    });
    mockRecords.set('revokedTok', {
      id: 'sh_2',
      token: 'revokedTok',
      kind: 'run',
      image_key: 'cards/2026/12/sh_2.png',
      revoked_at: new Date('2026-12-10T10:00:00.000Z'),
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

    const moduleRef = await Test.createTestingModule({
      controllers: [PublicSharesController],
      providers: [
        SharesService,
        {
          provide: PrismaService,
          useValue: prisma,
        },
        {
          provide: AppConfig,
          useValue: { publicBaseUrl: 'http://localhost:3007' },
        },
        {
          provide: ActivityClient,
          useValue: {},
        },
        {
          provide: RoomClient,
          useValue: {},
        },
        {
          provide: CardRendererService,
          useValue: {},
        },
        {
          provide: CARD_STORAGE,
          useValue: cardStorage,
        },
        {
          provide: MetricsService,
          useValue: new MetricsService(),
        },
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

  it('returns 404 with Cache-Control no-store for unknown and revoked tokens on /s/{token} and /s/{token}/image.png', async () => {
    for (const token of ['unknown999', 'revokedTok']) {
      const pageRes = await request(app.getHttpServer()).get(`/s/${token}`);
      expect(pageRes.status).toBe(404);
      expect(pageRes.body.error.code).toBe(ErrorCode.NOT_FOUND);
      expect(pageRes.headers['cache-control']).toContain('no-store');
      expect(pageRes.headers['cache-control']).toBe('private, no-store');

      const imgRes = await request(app.getHttpServer()).get(`/s/${token}/image.png`);
      expect(imgRes.status).toBe(404);
      expect(imgRes.body.error.code).toBe(ErrorCode.NOT_FOUND);
      expect(imgRes.headers['cache-control']).toContain('no-store');
      expect(imgRes.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('returns Open Graph HTML without lat, lng, latitude, longitude, or decimal coordinates for valid token', async () => {
    const res = await request(app.getHttpServer()).get('/s/validTok12');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('property="og:image"');
    expect(res.text).toContain('http://localhost:3007/s/validTok12/image.png');
    expect(res.text).not.toMatch(/\b(lat|lng|latitude|longitude)\b/i);
    expect(res.text).not.toMatch(/lat|lng|latitude|longitude/i);
    expect(res.text).not.toMatch(/-?\d{1,3}\.\d{3,}/);
    const htmlWithoutStyle = res.text.replace(/<style>[\s\S]*?<\/style>/i, '');
    expect(htmlWithoutStyle).not.toMatch(/-?\d+\.\d+/);
  });
});
