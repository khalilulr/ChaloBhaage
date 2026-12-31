import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { configureApp } from '../../app.setup';
import { AppConfig } from '../../common/config/app.config';
import { ErrorCode } from '../../common/errors/error-codes';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { MetricsService } from '../../common/metrics/metrics.service';
import {
  buildCardSvg,
  buildPrivacySafeRoutePreview,
  decodePolyline,
  encodePolyline,
  trimRoutePoints,
} from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityClient } from '../clients/activity.client';
import { RoomClient } from '../clients/room.client';
import { WalletClient } from '../clients/wallet.client';
import { ContractValidatorService } from '../events/contract-validator.service';
import { ProcessedEventsService } from '../events/processed-events.service';
import { ShareEventsHandler } from '../events/share-events.handler';
import { SubjectPurgeService } from '../events/subject-purge.service';
import { ShareExpiryJob } from '../jobs/share-expiry.job';
import { CARD_STORAGE, CardStorage } from '../storage/card-storage.interface';
import { CardRendererService } from './card-renderer.service';
import { PublicSharesController } from './public-shares.controller';
import { ShareRateLimitService } from './rate-limit.service';
import { ShareCardsController } from './share-cards.controller';
import { ShareConfigService } from './share-config.service';
import { SharesService } from './shares.service';

const LONG_TRACK_POINTS = Array.from({ length: 20 }, (_, i) => ({
  lat: 28.61391 + i * 0.0006,
  lng: 77.20902 + Math.sin(i * 0.3) * 0.0008 + i * 0.0003,
}));
const LONG_POLYLINE = encodePolyline(LONG_TRACK_POINTS);

describe('Share Cards API, Privacy, Config, Themes & Lifecycle', () => {
  let app: INestApplication;
  let storagePut: jest.Mock;
  let storageDelete: jest.Mock;
  let sharesStore: Array<{
    id: string;
    token: string;
    owner_id: string;
    kind: string;
    ref_id: string;
    include: unknown;
    theme: string;
    theme_id: string;
    theme_colors: unknown;
    options: unknown;
    status: string;
    title: string;
    date_label: string;
    distance_label: string;
    route_preview: unknown;
    image_key: string;
    idempotency_key: string | null;
    request_hash: string | null;
    dedupe_key: string | null;
    expires_at: Date | null;
    disabled_at: Date | null;
    disabled_reason: string | null;
    revoked_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>;
  let shareThemes: Array<{
    id: string;
    name: string;
    shop_item_id: string | null;
    colors: Record<string, string>;
    is_active: boolean;
    sort_order: number;
  }>;
  let shareConfigRow: {
    id: number;
    route_trim_m: number;
    route_jitter_ratio: number;
    route_max_points: number;
    expires_after_days: number | null;
    toggles: Record<string, { default: boolean }>;
    card_width: number;
    card_height: number;
    public_base_url: string | null;
  };
  let ownedByUser: Map<string, string[]>;
  let currentSubject = { sub: 'u_alice', sub_type: 'user' as 'user' | 'guest', premium: false };
  let lastSvgRendered = '';
  let eventsHandler: ShareEventsHandler;
  let expiryJob: ShareExpiryJob;
  let rateLimiter: ShareRateLimitService;
  let walletShouldFail = false;

  beforeAll(async () => {
    sharesStore = [];
    shareThemes = [
      {
        id: 'chalk',
        name: 'Chalk',
        shop_item_id: null,
        colors: {
          background: '#F1EDE4',
          surface: '#E6E0D3',
          border: '#CFC7B6',
          text: '#17191B',
          muted_text: '#5A5E63',
          accent: '#FF5B1F',
          route_stroke: '#000000',
        },
        is_active: true,
        sort_order: 10,
      },
      {
        id: 'dusk',
        name: 'Dusk',
        shop_item_id: 'theme_dusk',
        colors: {
          background: '#1F1435',
          surface: '#2D1B4E',
          border: '#4C3575',
          text: '#FFF7ED',
          muted_text: '#D6C7F0',
          accent: '#F97316',
          route_stroke: '#FB923C',
        },
        is_active: true,
        sort_order: 20,
      },
    ];
    shareConfigRow = {
      id: 1,
      route_trim_m: 150,
      route_jitter_ratio: 0.03,
      route_max_points: 48,
      expires_after_days: null,
      toggles: {
        route: { default: true },
        pace: { default: true },
        coins: { default: true },
        podium: { default: false },
      },
      card_width: 1080,
      card_height: 1350,
      public_base_url: null,
    };
    ownedByUser = new Map([['u_alice', ['theme_dusk']]]);

    const matchWhere = (
      row: (typeof sharesStore)[number],
      where: Record<string, unknown>,
    ): boolean => {
      if (!where) return true;
      for (const [k, v] of Object.entries(where)) {
        if (k === 'AND' && Array.isArray(v)) {
          if (!v.every((sub) => matchWhere(row, sub as Record<string, unknown>))) return false;
          continue;
        }
        if (k === 'OR' && Array.isArray(v)) {
          if (!v.some((sub) => matchWhere(row, sub as Record<string, unknown>))) return false;
          continue;
        }
        const val = row[k as keyof typeof row];
        if (v === null) {
          if (val !== null) return false;
        } else if (v && typeof v === 'object' && !(v instanceof Date)) {
          const ops = v as Record<string, unknown>;
          if ('not' in ops) {
            if (ops.not === null ? val === null : val === ops.not) return false;
          }
          if ('in' in ops && Array.isArray(ops.in)) {
            if (!ops.in.includes(val)) return false;
          }
          if ('gt' in ops && ops.gt instanceof Date) {
            if (!(val instanceof Date) || val.getTime() <= ops.gt.getTime()) return false;
          }
          if ('lte' in ops && ops.lte instanceof Date) {
            if (!(val instanceof Date) || val.getTime() > ops.lte.getTime()) return false;
          }
          if ('lt' in ops && ops.lt instanceof Date) {
            if (!(val instanceof Date) || val.getTime() >= ops.lt.getTime()) return false;
          }
        } else if (val !== v) {
          return false;
        }
      }
      return true;
    };

    const prisma = {
      shareConfig: {
        findUnique: jest.fn(async () => shareConfigRow),
      },
      shareTheme: {
        findMany: jest.fn(async ({ where }: { where?: { is_active?: boolean } }) =>
          shareThemes
            .filter((t) =>
              where?.is_active !== undefined ? t.is_active === where.is_active : true,
            )
            .sort((a, b) => a.sort_order - b.sort_order),
        ),
        findUnique: jest.fn(
          async ({ where }: { where: { id: string } }) =>
            shareThemes.find((t) => t.id === where.id) ?? null,
        ),
      },
      share: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
          const sorted = [...sharesStore].sort(
            (a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id.localeCompare(a.id),
          );
          return sorted.find((r) => matchWhere(r, where)) ?? null;
        }),
        findUnique: jest.fn(
          async ({ where }: { where: { id?: string; token?: string } }) =>
            sharesStore.find((r) =>
              where.id ? r.id === where.id : where.token ? r.token === where.token : false,
            ) ?? null,
        ),
        findMany: jest.fn(
          async ({ where, take }: { where?: Record<string, unknown>; take?: number }) => {
            const filtered = sharesStore
              .filter((r) => (where ? matchWhere(r, where) : true))
              .sort(
                (a, b) =>
                  b.created_at.getTime() - a.created_at.getTime() || b.id.localeCompare(a.id),
              );
            return take ? filtered.slice(0, take) : filtered;
          },
        ),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          if (sharesStore.some((r) => r.token === data.token)) {
            throw new Prisma.PrismaClientKnownRequestError('Unique', {
              code: 'P2002',
              clientVersion: '5.22.0',
              meta: { target: ['token'] },
            });
          }
          const now = new Date();
          const row = {
            id: String(data.id),
            token: String(data.token),
            owner_id: String(data.owner_id),
            kind: String(data.kind),
            ref_id: String(data.ref_id),
            include: data.include,
            theme: String(data.theme ?? 'chalk'),
            theme_id: String(data.theme_id ?? 'chalk'),
            theme_colors: data.theme_colors ?? {},
            options: data.options ?? {},
            status: String(data.status ?? 'active'),
            title: String(data.title ?? 'Verified Run'),
            date_label: String(data.date_label ?? ''),
            distance_label: String(data.distance_label ?? '0.00 KM'),
            route_preview: data.route_preview ?? { points: [] },
            image_key: String(data.image_key),
            idempotency_key: (data.idempotency_key as string | null) ?? null,
            request_hash: (data.request_hash as string | null) ?? null,
            dedupe_key: (data.dedupe_key as string | null) ?? null,
            expires_at: (data.expires_at as Date | null) ?? null,
            disabled_at: (data.disabled_at as Date | null) ?? null,
            disabled_reason: (data.disabled_reason as string | null) ?? null,
            revoked_at: (data.revoked_at as Date | null) ?? null,
            created_at: (data.created_at as Date) ?? now,
            updated_at: now,
          };
          sharesStore.push(row);
          return row;
        }),
        updateMany: jest.fn(
          async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            let count = 0;
            for (const row of sharesStore) {
              if (matchWhere(row, where)) {
                Object.assign(row, data, { updated_at: new Date() });
                count += 1;
              }
            }
            return { count };
          },
        ),
      },
    } as unknown as PrismaService;

    const activityClient = {
      getActivity: jest.fn(async (id: string) => {
        const records: Record<string, unknown> = {
          a_run_ok: {
            id: 'a_run_ok',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:34:56.000Z',
            duration_s: 1500,
            computed_distance_m: 5120,
            avg_pace_s_per_km: 293,
            coins_awarded: 40,
            route_polyline: LONG_POLYLINE,
            title: 'Lodhi Garden 05:34 AM 28.6139, 77.2090 u_alice Morning Run',
          },
          a_no_coins: {
            id: 'a_no_coins',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1000,
            computed_distance_m: 3000,
            avg_pace_s_per_km: 333,
            coins_awarded: 0,
            route_polyline: LONG_POLYLINE,
          },
          a_review: {
            id: 'a_review',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'needs_review',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
          },
          a_rejected: {
            id: 'a_rejected',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'rejected',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
          },
          a_pending: {
            id: 'a_pending',
            owner_id: 'u_alice',
            owner_type: 'user',
            type: 'run',
            status: 'pending',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
          },
          a_bob: {
            id: 'a_bob',
            owner_id: 'u_bob',
            owner_type: 'user',
            type: 'run',
            status: 'verified',
            started_at: '2026-12-10T05:00:00.000Z',
            duration_s: 1200,
          },
        };
        return records[id] ?? null;
      }),
    } as unknown as ActivityClient;

    const roomClient = {
      getRoomResults: jest.fn(async (id: string) => {
        if (id === 'r_ok') {
          return {
            room_id: 'r_ok',
            mode: 'distance',
            status: 'finished',
            title: 'Evening 5K',
            finished_at: '2026-12-11T17:15:00.000Z',
            route_polyline: LONG_POLYLINE,
            results: [
              {
                member_id: 'm1',
                subject_id: 'u_alice',
                subject_type: 'user',
                name: 'Runner A',
                rank: 1,
                distance_m: 5000,
                finish_s: 1200,
                tied: false,
                coins_awarded: 60,
                activity_id: 'a_run_ok',
                activity_status: 'verified',
                verification_state: 'verified',
              },
              {
                member_id: 'm2',
                subject_id: 'u_carol',
                subject_type: 'user',
                name: 'Runner B',
                rank: 2,
                distance_m: 5000,
                finish_s: 1260,
                tied: false,
                activity_id: 'a_bob',
                activity_status: 'verified',
                verification_state: 'verified',
              },
            ],
          };
        }
        if (id === 'r_pending') {
          return {
            room_id: 'r_pending',
            mode: 'distance',
            status: 'finished',
            finished_at: '2026-12-11T17:15:00.000Z',
            route_polyline: LONG_POLYLINE,
            results: [
              {
                member_id: 'm1',
                subject_id: 'u_alice',
                subject_type: 'user',
                rank: 1,
                distance_m: 5000,
                finish_s: 1200,
                activity_id: 'a_pending',
                activity_status: 'pending',
                verification_state: 'pending',
              },
            ],
          };
        }
        if (id === 'r_disqualified') {
          return {
            room_id: 'r_disqualified',
            mode: 'distance',
            status: 'finished',
            finished_at: '2026-12-11T17:15:00.000Z',
            route_polyline: LONG_POLYLINE,
            results: [
              {
                member_id: 'm1',
                subject_id: 'u_alice',
                subject_type: 'user',
                rank: null,
                original_rank: 1,
                distance_m: 5000,
                finish_s: 1100,
                activity_id: 'a_rejected',
                activity_status: 'rejected',
                verification_state: 'disqualified',
              },
            ],
          };
        }
        if (id === 'r_deleted_activity') {
          return {
            room_id: 'r_deleted_activity',
            mode: 'distance',
            status: 'finished',
            finished_at: '2026-12-11T17:15:00.000Z',
            route_polyline: LONG_POLYLINE,
            results: [
              {
                member_id: 'm1',
                subject_id: 'u_alice',
                subject_type: 'user',
                rank: 1,
                distance_m: 5000,
                finish_s: 1200,
                activity_id: 'a_missing_404',
                activity_status: 'verified',
                verification_state: 'verified',
              },
            ],
          };
        }
        if (id === 'r_adjusted') {
          return {
            room_id: 'r_adjusted',
            mode: 'distance',
            status: 'finished',
            results_version: 2,
            finished_at: '2026-12-11T17:15:00.000Z',
            route_polyline: LONG_POLYLINE,
            results: [
              {
                member_id: 'm0',
                subject_id: 'u_cheater',
                subject_type: 'user',
                rank: null,
                original_rank: 1,
                distance_m: 5000,
                finish_s: 900,
                activity_status: 'rejected',
                verification_state: 'disqualified',
              },
              {
                member_id: 'm1',
                subject_id: 'u_alice',
                subject_type: 'user',
                rank: 1,
                original_rank: 2,
                distance_m: 5000,
                finish_s: 1200,
                tied: false,
                coins_awarded: 60,
                activity_id: 'a_run_ok',
                activity_status: 'verified',
                verification_state: 'verified',
              },
              {
                member_id: 'm2',
                subject_id: 'u_carol',
                subject_type: 'user',
                rank: 2,
                original_rank: 3,
                distance_m: 5000,
                finish_s: 1260,
                tied: false,
                activity_id: 'a_bob',
                activity_status: 'verified',
                verification_state: 'verified',
              },
            ],
          };
        }
        return null;
      }),
    } as unknown as RoomClient;

    const walletClient = {
      getShopItems: jest.fn(async () => {
        if (walletShouldFail) {
          const { UpstreamUnavailableError } = await import('../clients/activity.client');
          throw new UpstreamUnavailableError('wallet', 'wallet down');
        }
        return [
          {
            id: 'theme_dusk',
            name: 'Dusk',
            category: 'card_theme',
            price: 150,
            is_active: true,
            is_pro_only: false,
            is_consumable: false,
            preview: {},
          },
        ];
      }),
      getOwnedItems: jest.fn(async (ownerId: string) => {
        if (walletShouldFail) {
          const { UpstreamUnavailableError } = await import('../clients/activity.client');
          throw new UpstreamUnavailableError('wallet', 'wallet down');
        }
        return (ownedByUser.get(ownerId) ?? []).map((id) => ({
          item_id: id,
          category: 'card_theme',
          quantity: 1,
          equipped: false,
        }));
      }),
    } as unknown as WalletClient;

    storagePut = jest.fn(async () => undefined);
    storageDelete = jest.fn(async () => undefined);
    const cardStorage: CardStorage = {
      put: storagePut,
      getStream: jest.fn(),
      delete: storageDelete,
    };

    const cardRenderer = {
      render: jest.fn(async (input) => {
        lastSvgRendered = buildCardSvg(input);
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from('fake-png-bytes'),
        ]);
      }),
    } as unknown as CardRendererService;

    rateLimiter = new ShareRateLimitService();
    const processedSet = new Set<string>();
    const processedEvents = {
      exists: jest.fn(async (id: string) => processedSet.has(id)),
      markProcessed: jest.fn(async (id: string) => {
        processedSet.add(id);
      }),
    } as unknown as ProcessedEventsService;

    const moduleRef = await Test.createTestingModule({
      controllers: [ShareCardsController, PublicSharesController],
      providers: [
        ShareConfigService,
        SharesService,
        ShareExpiryJob,
        ShareEventsHandler,
        ContractValidatorService,
        { provide: ProcessedEventsService, useValue: processedEvents },
        { provide: SubjectPurgeService, useValue: { purgeSubjectInBatches: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        {
          provide: AppConfig,
          useValue: {
            publicBaseUrl: 'http://localhost:3000',
            createRateLimitMax: 25,
            createRateLimitWindowMs: 60000,
          },
        },
        { provide: ActivityClient, useValue: activityClient },
        { provide: RoomClient, useValue: roomClient },
        { provide: WalletClient, useValue: walletClient },
        { provide: CardRendererService, useValue: cardRenderer },
        { provide: CARD_STORAGE, useValue: cardStorage },
        { provide: MetricsService, useValue: new MetricsService() },
        { provide: ShareRateLimitService, useValue: rateLimiter },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().subject = currentSubject;
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    eventsHandler = app.get(ShareEventsHandler);
    expiryJob = app.get(ShareExpiryJob);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    sharesStore.length = 0;
    storagePut.mockClear();
    storageDelete.mockClear();
    rateLimiter.reset();
    walletShouldFail = false;
    shareThemes[1].is_active = true;
    shareConfigRow.expires_after_days = null;
    currentSubject = { sub: 'u_alice', sub_type: 'user', premium: false };
    ownedByUser.set('u_alice', ['theme_dusk']);
    ownedByUser.set('u_bob', []);
    lastSvgRendered = '';
  });

  it('serves GET /v1/share-cards/config to guests and users with DB themes and live Wallet prices', async () => {
    currentSubject = { sub: 'g_guest', sub_type: 'guest', premium: false };
    const res = await request(app.getHttpServer()).get('/v1/share-cards/config');
    expect(res.status).toBe(200);
    expect(res.body.data.themes).toHaveLength(2);
    expect(res.body.data.themes[0]).toMatchObject({
      id: 'chalk',
      shop_item_id: null,
      price: null,
    });
    expect(res.body.data.themes[1]).toMatchObject({
      id: 'dusk',
      shop_item_id: 'theme_dusk',
      price: 150,
    });
    expect(res.body.data.card).toEqual({ width: 1080, height: 1350 });
  });

  it('returns shop_item_id=null and price=null when a theme shop item is missing from wallet-service', async () => {
    shareThemes.push({
      id: 'aurora',
      name: 'Aurora',
      shop_item_id: 'theme_aurora',
      colors: { background: '#052E16' },
      is_active: true,
      sort_order: 30,
    });
    try {
      const res = await request(app.getHttpServer()).get('/v1/share-cards/config');
      expect(res.status).toBe(200);
      const aurora = res.body.data.themes.find((t: { id: string }) => t.id === 'aurora');
      expect(aurora).toMatchObject({
        id: 'aurora',
        shop_item_id: null,
        price: null,
      });
    } finally {
      const idx = shareThemes.findIndex((t) => t.id === 'aurora');
      if (idx >= 0) shareThemes.splice(idx, 1);
    }
  });

  it('checks all eligibility reasons cleanly and returns normalized preview for verified runs and races', async () => {
    const missing = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?activity_id=a_unknown',
    );
    expect(missing.status).toBe(200);
    expect(missing.body.data.eligible).toBe(false);
    expect(missing.body.data.reason).toBe('not_found');

    const notOwner = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?activity_id=a_bob',
    );
    expect(notOwner.body.data.reason).toBe('not_owner');

    const review = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?activity_id=a_review',
    );
    expect(review.body.data.reason).toBe('pending_review');

    const rejected = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?activity_id=a_rejected',
    );
    expect(rejected.body.data.reason).toBe('rejected');

    const pending = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?activity_id=a_pending',
    );
    expect(pending.body.data.reason).toBe('not_verified');

    const okRun = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?activity_id=a_run_ok',
    );
    expect(okRun.status).toBe(200);
    expect(okRun.body.data.eligible).toBe(true);
    expect(okRun.body.data.preview.date).toBe('2026-12-10');
    expect(okRun.body.data.preview.route_preview.points.length).toBeGreaterThanOrEqual(2);
    expect(okRun.body.data.available_toggles).toEqual({
      route: true,
      pace: true,
      coins: true,
      podium: false,
    });

    const okRace = await request(app.getHttpServer()).get(
      '/v1/share-cards/eligibility?room_id=r_ok',
    );
    expect(okRace.status).toBe(200);
    expect(okRace.body.data.eligible).toBe(true);
    expect(okRace.body.data.preview.podium_label).toBe('#1 of 2');
    expect(okRace.body.data.preview.title).toBe('Race · 11 Dec 2026');
    expect(okRace.body.data.available_toggles.podium).toBe(true);
  });

  it('enforces auth, idempotency, dedupe, theme ownership, option validation, and service unavailability', async () => {
    currentSubject = { sub: 'g_guest', sub_type: 'guest', premium: false };
    const guestRes = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_guest')
      .send({ activity_id: 'a_run_ok', options: { route: true } });
    expect(guestRes.status).toBe(403);
    expect(guestRes.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    currentSubject = { sub: 'u_alice', sub_type: 'user', premium: false };
    const noKey = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .send({ activity_id: 'a_run_ok', options: { route: true } });
    expect(noKey.status).toBe(422);
    expect(noKey.body.error.code).toBe(ErrorCode.IDEMPOTENCY_KEY_REQUIRED);

    const podiumOnRun = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_podium_run')
      .send({ activity_id: 'a_run_ok', options: { podium: true } });
    expect(podiumOnRun.status).toBe(422);
    expect(podiumOnRun.body.error.code).toBe(ErrorCode.OPTION_NOT_AVAILABLE);

    const coinsWhenZero = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_nocoins')
      .send({ activity_id: 'a_no_coins', options: { coins: true } });
    expect(coinsWhenZero.status).toBe(422);
    expect(coinsWhenZero.body.error.code).toBe(ErrorCode.OPTION_NOT_AVAILABLE);

    ownedByUser.set('u_alice', []);
    const unownedTheme = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_unowned')
      .send({ activity_id: 'a_run_ok', theme_id: 'dusk', options: { route: true, pace: true } });
    expect(unownedTheme.status).toBe(403);
    expect(unownedTheme.body.error.code).toBe(ErrorCode.THEME_NOT_OWNED);
    expect(unownedTheme.body.error.details).toEqual({ shop_item_id: 'theme_dusk', price: 150 });

    walletShouldFail = true;
    const walletDown = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_wdown')
      .send({ activity_id: 'a_run_ok', theme_id: 'dusk', options: { route: true } });
    expect(walletDown.status).toBe(503);
    expect(walletDown.body.error.code).toBe(ErrorCode.SERVICE_UNAVAILABLE);
    walletShouldFail = false;

    ownedByUser.set('u_alice', ['theme_dusk']);
    const created = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_create_1')
      .send({
        activity_id: 'a_run_ok',
        theme_id: 'dusk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(created.status).toBe(201);
    expect(created.body.data.existing).toBe(false);
    expect(created.body.data.theme_id).toBe('dusk');

    // Same Idempotency-Key returns same card (200)
    const replay = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_create_1')
      .send({
        activity_id: 'a_run_ok',
        theme_id: 'dusk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(replay.status).toBe(200);
    expect(replay.body.data.id).toBe(created.body.data.id);

    // Same key with different payload returns 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_create_1')
      .send({
        activity_id: 'a_run_ok',
        theme_id: 'chalk',
        options: { route: false, pace: true, coins: true, podium: false },
      });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);

    // Different key but same activity + options returns existing active card with 200 and existing=true
    const dup = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'k_create_2')
      .send({
        activity_id: 'a_run_ok',
        theme_id: 'dusk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(dup.status).toBe(200);
    expect(dup.body.data.existing).toBe(true);
    expect(dup.body.data.id).toBe(created.body.data.id);
    expect(storagePut).toHaveBeenCalledTimes(1);

    // Deactivating theme in admin does not break already created card listing/rendering
    shareThemes[1].is_active = false;
    const listed = await request(app.getHttpServer()).get('/v1/share-cards');
    expect(listed.status).toBe(200);
    expect(listed.body.data.items).toHaveLength(1);
    expect(listed.body.data.items[0].thumbnail).toEqual({
      background: '#1F1435',
      route_stroke: '#FB923C',
    });
  });

  it('paginates list, hides revoked by default, and enforces owner revoke rules', async () => {
    const c1 = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'p_1')
      .send({ activity_id: 'a_run_ok', options: { route: true, pace: false, coins: false } });
    await new Promise((r) => setTimeout(r, 10));
    const c2 = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'p_2')
      .send({ activity_id: 'a_no_coins', options: { route: true, pace: false, coins: false } });
    await new Promise((r) => setTimeout(r, 10));
    const c3 = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'p_3')
      .send({ room_id: 'r_ok', options: { route: true, pace: true, podium: true, coins: true } });

    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);
    expect(c3.status).toBe(201);

    const page1 = await request(app.getHttpServer()).get('/v1/share-cards?limit=2');
    expect(page1.status).toBe(200);
    expect(page1.body.data.items).toHaveLength(2);
    expect(page1.body.data.next_cursor).toBeTruthy();

    const page2 = await request(app.getHttpServer()).get(
      `/v1/share-cards?limit=2&cursor=${page1.body.data.next_cursor}`,
    );
    expect(page2.status).toBe(200);
    expect(page2.body.data.items).toHaveLength(1);
    expect(page2.body.data.next_cursor).toBeNull();

    // Another user trying to revoke Alice's card gets 404
    currentSubject = { sub: 'u_bob', sub_type: 'user', premium: false };
    const bobRevoke = await request(app.getHttpServer()).delete(
      `/v1/share-cards/${c1.body.data.id}`,
    );
    expect(bobRevoke.status).toBe(404);

    // Owner revokes, repeats safely, and missing own card ID returns idempotent success
    currentSubject = { sub: 'u_alice', sub_type: 'user', premium: false };
    const del1 = await request(app.getHttpServer()).delete(`/v1/share-cards/${c1.body.data.id}`);
    expect(del1.status).toBe(200);
    expect(del1.body.data.status).toBe('revoked');

    const del2 = await request(app.getHttpServer()).delete(`/v1/share-cards/${c1.body.data.id}`);
    expect(del2.status).toBe(200);

    const delMissing = await request(app.getHttpServer()).delete('/v1/share-cards/sh_nonexistent');
    expect(delMissing.status).toBe(200);

    const afterRevoke = await request(app.getHttpServer()).get('/v1/share-cards');
    expect(afterRevoke.body.data.items).toHaveLength(2);

    const onlyRevoked = await request(app.getHttpServer()).get('/v1/share-cards?status=revoked');
    expect(onlyRevoked.body.data.items).toHaveLength(1);
  });

  it('disables cards on activity.flagged and appeal.resolved (upheld) and expires via job', async () => {
    shareConfigRow.expires_after_days = 7;
    const created = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'life_1')
      .send({ activity_id: 'a_run_ok', options: { route: true, pace: true, coins: false } });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;

    // Appeal overturned leaves card active
    await eventsHandler.handleEnvelope('appeal.resolved', {
      event_id: 'ev_app_overturned',
      type: 'appeal.resolved',
      version: 1,
      occurred_at: '2026-12-12T10:00:00.000Z',
      producer: 'verification-service',
      trace_id: 'tr_1',
      payload: {
        appeal_id: 'ap_1',
        activity_id: 'a_run_ok',
        user_id: 'u_alice',
        outcome: 'overturned',
      },
    });
    expect(sharesStore.find((s) => s.id === id)?.status).toBe('active');

    // Appeal upheld disables card idempotently
    await eventsHandler.handleEnvelope('appeal.resolved', {
      event_id: 'ev_app_upheld',
      type: 'appeal.resolved',
      version: 1,
      occurred_at: '2026-12-12T10:05:00.000Z',
      producer: 'verification-service',
      trace_id: 'tr_2',
      payload: {
        appeal_id: 'ap_2',
        activity_id: 'a_run_ok',
        user_id: 'u_alice',
        outcome: 'upheld',
      },
    });
    expect(sharesStore.find((s) => s.id === id)?.status).toBe('disabled');
    expect(storageDelete).toHaveBeenCalledTimes(1);

    // Expiry job marks past-expires_at active cards expired
    const created2 = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'life_2')
      .send({ room_id: 'r_ok', options: { route: true, pace: true, coins: false, podium: true } });
    const raceCardId = created2.body.data.id as string;
    const raceCard = sharesStore.find((s) => s.id === raceCardId)!;
    raceCard.expires_at = new Date(Date.now() - 60_000);

    const sweep = await expiryJob.runOnce(new Date());
    expect(sweep.expiredCount).toBe(1);
    expect(sharesStore.find((s) => s.id === raceCardId)?.status).toBe('expired');
    expect((await expiryJob.runOnce(new Date())).expiredCount).toBe(0);
  });

  it('MANDATORY PRIVACY: trims start/end, jitters repeated routes, and strips geo coords, precise time, and owner ID', async () => {
    const rawDecoded = decodePolyline(LONG_POLYLINE);
    const trimmed = trimRoutePoints(rawDecoded, 150);
    expect(trimmed.length).toBeLessThan(rawDecoded.length);
    expect(trimmed[0]).not.toEqual(rawDecoded[0]);
    expect(trimmed[trimmed.length - 1]).not.toEqual(rawDecoded[rawDecoded.length - 1]);

    // Fixed seed per activity: repeated previews/cards from the same run produce the exact same
    // silhouette so multiple cards cannot be averaged to recover the true route.
    const sameA = buildPrivacySafeRoutePreview(LONG_POLYLINE, { seed: 'run:a_run_ok' });
    const sameB = buildPrivacySafeRoutePreview(LONG_POLYLINE, { seed: 'run:a_run_ok' });
    const other = buildPrivacySafeRoutePreview(LONG_POLYLINE, { seed: 'run:a_other' });
    expect(sameA.points.length).toBeGreaterThanOrEqual(2);
    expect(sameB.points).toEqual(sameA.points);
    expect(other.points[0]).not.toEqual(sameA.points[0]);
    for (const [x, y] of sameA.points) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
    }

    const res = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'priv_1')
      .send({
        activity_id: 'a_run_ok',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(res.status).toBe(201);

    const cardJson = JSON.stringify(res.body.data);
    // Server-generated title from type + date only: user-written title, place name & time never appear
    expect(res.body.data.title).toBe('Run · 10 Dec 2026');
    expect(res.body.data.date).toBe('2026-12-10');
    expect(cardJson).not.toContain('Lodhi Garden');
    expect(cardJson).not.toContain('Morning Run');
    expect(cardJson).not.toContain('05:34');
    expect(cardJson).not.toContain('05:34:56');
    expect(cardJson).not.toContain('u_alice');
    expect(cardJson).not.toMatch(/28\.61|77\.20/);
    expect(lastSvgRendered).not.toContain('Lodhi Garden');
    expect(lastSvgRendered).not.toContain('Morning Run');
    expect(lastSvgRendered).not.toContain('u_alice');
    expect(lastSvgRendered).not.toMatch(/28\.61|77\.20/);
    expect(lastSvgRendered).not.toMatch(/05:34/);
    expect(lastSvgRendered).not.toMatch(/\b(lat|lng|latitude|longitude)\b/i);

    // Public HTML/OG for the run card also never exposes user title, place name, time, or owner ID
    const runToken = String(res.body.data.url).split('/').pop()!;
    const runHtml = await request(app.getHttpServer()).get(`/s/${runToken}`);
    expect(runHtml.status).toBe(200);
    expect(runHtml.text).not.toContain('Lodhi Garden');
    expect(runHtml.text).not.toContain('05:34');
    expect(runHtml.text).not.toContain('u_alice');

    // Race card podium privacy: shows "#1 of 2" only, never other runners' names or room title
    const raceRes = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'priv_race_1')
      .send({
        room_id: 'r_ok',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: true, podium: true },
      });
    expect(raceRes.status).toBe(201);
    expect(raceRes.body.data.title).toBe('Race · 11 Dec 2026');
    const raceJson = JSON.stringify(raceRes.body.data);
    expect(raceJson).not.toContain('Runner A');
    expect(raceJson).not.toContain('Runner B');
    expect(raceJson).not.toContain('u_carol');
    expect(raceJson).not.toContain('Evening 5K');
    expect(lastSvgRendered).toContain('#1 of 2');
    expect(lastSvgRendered).not.toContain('Runner A');
    expect(lastSvgRendered).not.toContain('Runner B');
    expect(lastSvgRendered).not.toContain('u_carol');
    expect(lastSvgRendered).not.toContain('Evening 5K');

    const raceToken = String(raceRes.body.data.url).split('/').pop()!;
    const raceHtml = await request(app.getHttpServer()).get(`/s/${raceToken}`);
    expect(raceHtml.status).toBe(200);
    expect(raceHtml.text).not.toContain('Runner A');
    expect(raceHtml.text).not.toContain('Runner B');
    expect(raceHtml.text).not.toContain('u_carol');
    expect(raceHtml.text).not.toContain('Evening 5K');
  });

  it('disables active share cards on activity.deleted and returns 410 on /s/:token', async () => {
    const created = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'del_card_1')
      .send({
        activity_id: 'a_run_ok',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: true, podium: false },
      });
    expect(created.status).toBe(201);
    const token = String(created.body.data.url).split('/').pop()!;

    await eventsHandler.handleEnvelope('activity.deleted', {
      event_id: 'ev_a_run_ok_deleted',
      type: 'activity.deleted',
      version: 1,
      occurred_at: '2026-12-20T10:00:00.000Z',
      producer: 'activity-service',
      trace_id: 'tr_del',
      payload: {
        activity_id: 'a_run_ok',
        owner_id: 'u_alice',
        owner_type: 'user',
        type: 'run',
        previous_status: 'verified',
        started_at: '2026-12-10T05:34:56.000Z',
        deleted_at: '2026-12-20T10:00:00.000Z',
      },
    });

    const pageRes = await request(app.getHttpServer()).get(`/s/${token}`);
    expect(pageRes.status).toBe(410);
  });

  it('requires verified race activity and renders adjusted #N of M excluding disqualified runners', async () => {
    const eligPending = await request(app.getHttpServer())
      .get('/v1/share-cards/eligibility')
      .query({ room_id: 'r_pending' });
    expect(eligPending.status).toBe(200);
    expect(eligPending.body.data.eligible).toBe(false);
    expect(eligPending.body.data.reason).toBe('not_verified');

    const createDisq = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'race_disq_1')
      .send({
        room_id: 'r_disqualified',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: false, podium: true },
      });
    expect(createDisq.status).toBe(422);

    const eligDeleted = await request(app.getHttpServer())
      .get('/v1/share-cards/eligibility')
      .query({ room_id: 'r_deleted_activity' });
    expect(eligDeleted.status).toBe(200);
    expect(eligDeleted.body.data.eligible).toBe(false);

    const eligAdj = await request(app.getHttpServer())
      .get('/v1/share-cards/eligibility')
      .query({ room_id: 'r_adjusted' });
    expect(eligAdj.status).toBe(200);
    expect(eligAdj.body.data.eligible).toBe(true);
    expect(eligAdj.body.data.preview.podium_label).toBe('#1 of 2');

    const createAdj = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'race_adj_1')
      .send({
        room_id: 'r_adjusted',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: true, podium: true },
      });
    expect(createAdj.status).toBe(201);
    expect(lastSvgRendered).toContain('#1 of 2');
    expect(lastSvgRendered).not.toContain('of 3');
  });

  it('disables race cards on room.results_updated (DQ & rank shift) and activity.rejected, allowing non-DQ regeneration', async () => {
    const firstCard = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'race_shift_1')
      .send({
        room_id: 'r_ok',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: true, podium: true },
      });
    expect(firstCard.status).toBe(201);
    const firstToken = String(firstCard.body.data.url).split('/').pop()!;

    // Simulate position shift for u_alice in r_ok
    await eventsHandler.handleEnvelope('room.results_updated', {
      event_id: 'ev_room_upd_shift_1',
      type: 'room.results_updated',
      version: 1,
      occurred_at: '2026-12-20T11:00:00.000Z',
      producer: 'room-service',
      trace_id: 'tr_room_upd',
      payload: {
        room_id: 'r_ok',
        results_version: 2,
        reason: 'ranks_adjusted',
        trigger_activity_id: 'a_other',
        trigger_subject_id: 'u_cheater',
        podium_ids: ['m1', 'm2'],
        affected_members: [
          {
            member_id: 'm1',
            subject_id: 'u_alice',
            subject_type: 'user',
            previous_rank: 2,
            new_rank: 1,
            disqualified: false,
            restored: false,
            verification_state: 'verified',
          },
        ],
      },
    });

    const oldLink = await request(app.getHttpServer()).get(`/s/${firstToken}`);
    expect(oldLink.status).toBe(410);

    // Non-DQ runner can regenerate a fresh active card
    const regenCard = await request(app.getHttpServer())
      .post('/v1/share-cards')
      .set('Idempotency-Key', 'race_shift_2')
      .send({
        room_id: 'r_adjusted',
        theme_id: 'chalk',
        options: { route: true, pace: true, coins: true, podium: true },
      });
    expect(regenCard.status).toBe(201);
    expect(regenCard.body.data.id).not.toBe(firstCard.body.data.id);

    // Now reject u_alice's race activity via activity.rejected -> disables regenerated race card
    await eventsHandler.handleEnvelope('activity.rejected', {
      event_id: 'ev_act_rej_race_1',
      type: 'activity.rejected',
      version: 1,
      occurred_at: '2026-12-20T12:00:00.000Z',
      producer: 'verification-service',
      trace_id: 'tr_rej',
      payload: {
        activity_id: 'a_run_ok',
        owner_id: 'u_alice',
        owner_type: 'user',
        type: 'run',
        started_at: '2026-12-10T05:34:56.000Z',
        distance_m: 5000,
        duration_s: 1200,
        avg_pace_s_per_km: 240,
        room_id: 'r_adjusted',
        risk_level: 'high',
        config_version: 1,
        review_id: 'rev_1',
        source: 'review',
      },
    });

    const regenToken = String(regenCard.body.data.url).split('/').pop()!;
    const afterReject = await request(app.getHttpServer()).get(`/s/${regenToken}`);
    expect(afterReject.status).toBe(410);
  });
});
