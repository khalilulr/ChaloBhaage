import * as http from 'http';
import { AppConfig } from '../../common/config/app.config';
import { ActivityClient, UpstreamUnavailableError } from './activity.client';
import { RoomClient } from './room.client';
import { WalletClient } from './wallet.client';

describe('Internal HTTP clients', () => {
  let server: http.Server;
  let baseUrl: string;
  let lastTokenHeader: string | undefined;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      lastTokenHeader = req.headers['x-internal-token'] as string | undefined;

      if (req.url === '/internal/activities/a_ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              id: 'a_ok',
              owner_id: 'u_1',
              owner_type: 'user',
              type: 'run',
              status: 'verified',
              started_at: '2026-12-10T05:00:00.000Z',
              duration_s: 1200,
              coins_awarded: 40,
              route_polyline: '_p~iF~ps|U_ulLnnqC',
            },
            error: null,
          }),
        );
        return;
      }

      if (req.url === '/internal/rooms/r_ok/results') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            room_id: 'r_ok',
            mode: 'distance',
            status: 'finished',
            results: [
              {
                member_id: 'm_1',
                subject_id: 'u_1',
                subject_type: 'user',
                rank: 1,
                distance_m: 5000,
                finish_s: 1200,
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/internal/rooms/r_unfinished/results') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: null,
            error: { code: 'ROOM_NOT_FINISHED', message: 'Not finished' },
          }),
        );
        return;
      }

      if (req.url === '/internal/shop/items?category=card_theme') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              items: [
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
              ],
            },
            error: null,
          }),
        );
        return;
      }

      if (req.url === '/internal/shop/owned?owner_id=u_1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              items: [
                {
                  item_id: 'theme_dusk',
                  category: 'card_theme',
                  quantity: 1,
                  equipped: true,
                },
              ],
            },
            error: null,
          }),
        );
        return;
      }

      if (
        req.url === '/internal/activities/a_err' ||
        req.url === '/internal/rooms/r_err/results' ||
        req.url === '/internal/shop/owned?owner_id=u_err'
      ) {
        res.writeHead(500);
        res.end('boom');
        return;
      }

      if (req.url === '/internal/activities/a_slow') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('{}');
          }
        }, 1000);
        timer.unref();
        res.on('close', () => clearTimeout(timer));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('ActivityClient sends X-Internal-Token, unwraps envelope, handles 404/500/timeout', async () => {
    const config = {
      activityUrl: baseUrl,
      roomUrl: baseUrl,
      walletUrl: baseUrl,
      internalApiToken: 'tok_secret',
      walletInternalToken: 'tok_secret',
      upstreamTimeoutMs: 2000,
    } as AppConfig;
    const client = new ActivityClient(config);

    const found = await client.getActivity('a_ok');
    expect(lastTokenHeader).toBe('tok_secret');
    expect(found?.id).toBe('a_ok');

    expect(await client.getActivity('a_missing')).toBeNull();
    await expect(client.getActivity('a_err')).rejects.toThrow(UpstreamUnavailableError);

    const fastTimeoutClient = new ActivityClient({
      ...config,
      upstreamTimeoutMs: 100,
    } as AppConfig);
    await expect(fastTimeoutClient.getActivity('a_slow')).rejects.toThrow(UpstreamUnavailableError);
  });

  it('RoomClient fetches results, maps 409 unfinished cleanly, and handles 404/500', async () => {
    const config = {
      activityUrl: baseUrl,
      roomUrl: baseUrl,
      walletUrl: baseUrl,
      internalApiToken: 'tok_secret',
      walletInternalToken: 'tok_secret',
      upstreamTimeoutMs: 2000,
    } as AppConfig;
    const client = new RoomClient(config);

    const found = await client.getRoomResults('r_ok');
    expect(lastTokenHeader).toBe('tok_secret');
    expect(found?.room_id).toBe('r_ok');
    expect(found?.results).toHaveLength(1);

    const unfinished = await client.getRoomResults('r_unfinished');
    expect(unfinished?.status).toBe('running');

    expect(await client.getRoomResults('r_missing')).toBeNull();
    await expect(client.getRoomResults('r_err')).rejects.toThrow(UpstreamUnavailableError);
  });

  it('WalletClient reads internal shop items and owned items and throws UpstreamUnavailableError on 500', async () => {
    const config = {
      walletUrl: baseUrl,
      walletInternalToken: 'tok_secret',
      internalApiToken: 'tok_secret',
      upstreamTimeoutMs: 2000,
    } as AppConfig;
    const wallet = new WalletClient(config);

    const items = await wallet.getShopItems('card_theme');
    expect(items).toHaveLength(1);
    expect(items[0].price).toBe(150);

    const owned = await wallet.getOwnedItems('u_1');
    expect(owned[0].item_id).toBe('theme_dusk');

    await expect(wallet.getOwnedItems('u_err')).rejects.toThrow(UpstreamUnavailableError);
  });
});
