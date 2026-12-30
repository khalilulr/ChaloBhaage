import { Readable } from 'stream';
import { AppConfig } from '../../common/config/app.config';
import { RequestSubject } from '../../common/decorators/current-subject.decorator';
import { ErrorCode } from '../../common/errors/error-codes';
import { MetricsService } from '../../common/metrics/metrics.service';
import { CardRenderError } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { ActivityClient } from '../clients/activity.client';
import { RoomClient } from '../clients/room.client';
import { CardStorage } from '../storage/card-storage.interface';
import { CardRendererService } from './card-renderer.service';
import { buildPublicShareHtml } from './public-html';
import { SharesService } from './shares.service';

describe('SharesService (unit)', () => {
  const userSubject: RequestSubject = { sub: 'u_owner', sub_type: 'user', premium: false };
  const guestSubject: RequestSubject = { sub: 'g_1', sub_type: 'guest', premium: false };

  function makeDeps() {
    const store = new Map<string, Buffer>();
    const rows = new Map<string, Record<string, unknown>>();

    const prisma = {
      share: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          for (const existing of rows.values()) {
            if (existing.token === data.token) {
              throw Object.assign(new Error('Unique token conflict'), {
                code: 'P2002',
                meta: { target: ['token'] },
              });
            }
          }
          const created = { ...data, revoked_at: null, created_at: new Date() };
          rows.set(data.id as string, created);
          return created;
        }),
        findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
          return Array.from(rows.values()).filter(
            (r) => r.owner_id === where.owner_id && r.revoked_at === null,
          );
        }),
        findUnique: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
          if (where.id) return rows.get(where.id as string) ?? null;
          if (where.token) {
            return Array.from(rows.values()).find((r) => r.token === where.token) ?? null;
          }
          return null;
        }),
        updateMany: jest.fn(
          async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            const row = rows.get(where.id as string);
            if (!row || row.owner_id !== where.owner_id || row.revoked_at !== null) {
              return { count: 0 };
            }
            row.revoked_at = data.revoked_at;
            return { count: 1 };
          },
        ),
      },
    } as unknown as PrismaService;

    const config = {
      publicBaseUrl: 'http://localhost:3007',
    } as AppConfig;

    const activityClient = {
      getActivity: jest.fn(),
    } as unknown as jest.Mocked<ActivityClient>;

    const roomClient = {
      getRoomResults: jest.fn(),
    } as unknown as jest.Mocked<RoomClient>;

    const cardRenderer = {
      render: jest.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    } as unknown as jest.Mocked<CardRendererService>;

    const cardStorage: jest.Mocked<CardStorage> = {
      put: jest.fn(async (key: string, buf: Buffer) => {
        store.set(key, buf);
      }),
      getStream: jest.fn(async (key: string) => Readable.from([store.get(key) ?? Buffer.alloc(0)])),
      delete: jest.fn(async (key: string) => {
        store.delete(key);
      }),
    };

    const metrics = new MetricsService();
    const service = new SharesService(
      prisma,
      config,
      activityClient,
      roomClient,
      cardRenderer,
      cardStorage,
      metrics,
    );

    return {
      service,
      prisma,
      activityClient,
      roomClient,
      cardRenderer,
      cardStorage,
      store,
      rows,
    };
  }

  it('refuses guest callers', async () => {
    const { service } = makeDeps();
    await expect(
      service.createShare(guestSubject, { kind: 'run', ref_id: 'a_1', include: ['route'] }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });
    await expect(service.listOwnShares(guestSubject)).rejects.toMatchObject({
      code: ErrorCode.ACCOUNT_REQUIRED,
    });
    await expect(service.revokeShare('sh_1', guestSubject)).rejects.toMatchObject({
      code: ErrorCode.ACCOUNT_REQUIRED,
    });
  });

  it('enforces activity ownership, verified status, and not deleted for kind=run', async () => {
    const { service, activityClient, store, rows } = makeDeps();

    activityClient.getActivity.mockResolvedValueOnce(null);
    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_missing', include: ['route'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_other',
      owner_id: 'u_someone_else',
      owner_type: 'user',
      type: 'run',
      status: 'verified',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 1200,
    });
    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_other', include: ['route'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_deleted',
      owner_id: 'u_owner',
      owner_type: 'user',
      type: 'run',
      status: 'verified',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 1200,
      deleted_at: '2026-12-10T06:00:00.000Z',
    });
    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_deleted', include: ['route'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_pending',
      owner_id: 'u_owner',
      owner_type: 'user',
      type: 'run',
      status: 'pending',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 1200,
    });
    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_pending', include: ['route'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_SHAREABLE });

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_left',
      owner_id: 'u_owner',
      owner_type: 'user',
      type: 'run',
      status: 'left',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 420,
    });
    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_left', include: ['route'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_SHAREABLE });

    expect(store.size).toBe(0);
    expect(rows.size).toBe(0);
  });

  it('enforces finished membership for kind=race', async () => {
    const { service, roomClient } = makeDeps();

    roomClient.getRoomResults.mockResolvedValueOnce({
      room_id: 'r_1',
      mode: 'distance',
      status: 'finished',
      results: [
        {
          member_id: 'm_2',
          subject_id: 'u_other',
          subject_type: 'user',
          rank: 1,
          distance_m: 5000,
          finish_s: 1200,
        },
      ],
    });
    await expect(
      service.createShare(userSubject, { kind: 'race', ref_id: 'r_1', include: ['podium'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    roomClient.getRoomResults.mockResolvedValueOnce({
      room_id: 'r_2',
      mode: 'distance',
      status: 'finished',
      results: [
        {
          member_id: 'm_1',
          subject_id: 'u_owner',
          subject_type: 'user',
          rank: 2,
          distance_m: 1500,
          finish_s: null,
          left_early: true,
        },
      ],
    });
    await expect(
      service.createShare(userSubject, { kind: 'race', ref_id: 'r_2', include: ['podium'] }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_SHAREABLE });
  });

  it('returns 502 RENDER_FAILED and creates no object or row when rendering fails', async () => {
    const { service, activityClient, cardRenderer, cardStorage, store, rows } = makeDeps();

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_1',
      owner_id: 'u_owner',
      owner_type: 'user',
      type: 'run',
      status: 'verified',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 1200,
    });
    cardRenderer.render.mockRejectedValueOnce(new CardRenderError('boom'));

    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_1', include: ['pace'] }),
    ).rejects.toMatchObject({ code: ErrorCode.RENDER_FAILED });

    expect(cardStorage.put).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(rows.size).toBe(0);
  });

  it('deletes the uploaded object if DB insert fails after S3 upload', async () => {
    const { service, activityClient, prisma, cardStorage, store } = makeDeps();

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_1',
      owner_id: 'u_owner',
      owner_type: 'user',
      type: 'run',
      status: 'verified',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 1200,
    });
    (prisma.share.create as jest.Mock).mockRejectedValueOnce(new Error('DB connection lost'));

    await expect(
      service.createShare(userSubject, { kind: 'run', ref_id: 'a_1', include: ['pace'] }),
    ).rejects.toThrow('DB connection lost');

    expect(cardStorage.put).toHaveBeenCalledTimes(1);
    expect(cardStorage.delete).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  it('creates share with 10-char URL-safe token, revokes idempotently, and builds safe OG HTML', async () => {
    const { service, activityClient, store, rows } = makeDeps();

    activityClient.getActivity.mockResolvedValueOnce({
      id: 'a_1',
      owner_id: 'u_owner',
      owner_type: 'user',
      type: 'run',
      status: 'verified',
      started_at: '2026-12-10T05:00:00.000Z',
      duration_s: 1500,
      computed_distance_m: 5000,
      avg_pace_s_per_km: 300,
    });

    const created = await service.createShare(userSubject, {
      kind: 'run',
      ref_id: 'a_1',
      include: ['pace'],
    });

    expect(created.share_id).toMatch(/^sh_/);
    const token = created.url.split('/s/')[1];
    expect(token).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(created.image_url).toBe(`http://localhost:3007/s/${token}/image.png`);
    expect(store.size).toBe(1);
    expect(rows.size).toBe(1);

    const list = await service.listOwnShares(userSubject);
    expect(list.items).toHaveLength(1);

    const page = await service.getPublicSharePage(token);
    expect(page.html).toContain('property="og:image"');
    expect(page.html).toContain(created.image_url);
    expect(page.html).not.toMatch(/\b(lat|lng|latitude|longitude)\b/i);
    expect(page.html).not.toMatch(/-?\d{1,3}\.\d{3,}/);

    await service.revokeShare(created.share_id, userSubject);
    await service.revokeShare(created.share_id, userSubject); // repeatable
    expect(store.size).toBe(0);

    await expect(service.getPublicSharePage(token)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    await expect(service.getPublicShareImageStream(token)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('public HTML helper never emits map links or coordinates', () => {
    const html = buildPublicShareHtml({
      kind: 'race',
      pageUrl: 'http://localhost:3007/s/AbCdEf1234',
      imageUrl: 'http://localhost:3007/s/AbCdEf1234/image.png',
    });
    expect(html).toContain('ChaloBhaage Race Card');
    expect(html).not.toMatch(/openstreetmap|mapbox|leaflet|latitude|longitude/i);
  });
});
