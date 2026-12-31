import {
  ACTIVITY_UPLOAD_MAX_BODY_BYTES,
  ACTIVITY_UPLOAD_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  ROUTE_TABLE,
  RouteEntry,
} from '../src/config/route-table';
import { matchRoute } from '../src/config/route-matcher';

const SAMPLE_REQUEST_FOR_ROUTE: Record<
  string,
  { method: string; path: string; protocol?: 'http' | 'ws' }
> = {
  'identity-guests-create': { method: 'POST', path: '/v1/guests' },
  'identity-auth-forgot-password': {
    method: 'POST',
    path: '/v1/auth/forgot-password',
  },
  'identity-auth-reset-password': {
    method: 'POST',
    path: '/v1/auth/reset-password',
  },
  'identity-web-reset-password': {
    method: 'GET',
    path: '/reset-password',
  },
  'identity-web-delete-account': {
    method: 'GET',
    path: '/delete-account',
  },
  'identity-auth': { method: 'POST', path: '/v1/auth/login' },
  'identity-me': { method: 'GET', path: '/v1/me' },
  'identity-me-cancel-deletion': {
    method: 'POST',
    path: '/v1/me/cancel-deletion',
  },
  'identity-me-merge-guest': {
    method: 'POST',
    path: '/v1/me/merge-guest',
  },
  'identity-me-export': { method: 'GET', path: '/v1/me/export' },
  'progression-me-profile': { method: 'GET', path: '/v1/me/profile' },
  'progression-profile-area-ranks': {
    method: 'PATCH',
    path: '/v1/profile/area-ranks',
  },
  'progression-profile-me': { method: 'GET', path: '/v1/profile/me' },
  'progression-me-badges': { method: 'GET', path: '/v1/me/badges' },
  'progression-levels': { method: 'GET', path: '/v1/levels/3' },
  'progression-leaderboard': { method: 'GET', path: '/v1/leaderboard' },
  'progression-streak-root': { method: 'GET', path: '/v1/streak' },
  'progression-streak-freeze': { method: 'POST', path: '/v1/streak/freeze' },
  'progression-streak': { method: 'PATCH', path: '/v1/streak/timezone' },
  'verification-me-level-access': {
    method: 'GET',
    path: '/v1/me/level-access',
  },
  'verification-appeals': { method: 'GET', path: '/v1/appeals/ap_1' },
  'verification-activity-appeal': {
    method: 'POST',
    path: '/v1/activities/act_1/appeal',
  },
  'activity-upload': { method: 'POST', path: '/v1/activities' },
  'activity-other': { method: 'GET', path: '/v1/activities/act_1' },
  'wallet-main': { method: 'GET', path: '/v1/wallet/balance' },
  'wallet-shop-equip': {
    method: 'PUT',
    path: '/v1/shop/owned/theme_dusk/equip',
  },
  'wallet-shop': { method: 'POST', path: '/v1/shop/buy' },
  'room-config': { method: 'GET', path: '/v1/rooms/config' },
  'room-lookup': { method: 'GET', path: '/v1/rooms/lookup' },
  'room-by-code': { method: 'GET', path: '/v1/rooms/by-code/ABCD12' },
  'room-join': { method: 'POST', path: '/v1/rooms/ABCD12/join' },
  'room-paths': { method: 'GET', path: '/v1/rooms/rm_123/paths' },
  'room-other': { method: 'POST', path: '/v1/rooms' },
  'room-websocket': { method: 'GET', path: '/rooms/rm_123', protocol: 'ws' },
  'share-cards-config': { method: 'GET', path: '/v1/share-cards/config' },
  'share-cards-create': { method: 'POST', path: '/v1/share-cards' },
  'share-cards-api': { method: 'GET', path: '/v1/share-cards/eligibility' },
  'share-api': { method: 'POST', path: '/v1/shares' },
  'share-public-redirect': { method: 'GET', path: '/s/xyz123' },
  'subscription-api': { method: 'GET', path: '/v1/subscription/status' },
  'subscription-webhook-google': { method: 'POST', path: '/webhooks/google' },
  'config-public': { method: 'GET', path: '/v1/config' },
  'notification-devices': { method: 'POST', path: '/v1/devices' },
  'notification-prefs': { method: 'PATCH', path: '/v1/notification-prefs' },
};

describe('ROUTE_TABLE', () => {
  it('every row in ROUTE_TABLE has a corresponding test case', () => {
    const tableIds = ROUTE_TABLE.map((r) => r.id).sort();
    const testedIds = Object.keys(SAMPLE_REQUEST_FOR_ROUTE).sort();
    expect(testedIds).toEqual(tableIds);
  });

  it.each(ROUTE_TABLE.map((entry): [string, RouteEntry] => [entry.id, entry]))(
    'matches row %s (%s) when subscriptionsEnabled is true',
    (id, expected) => {
      const sample = SAMPLE_REQUEST_FOR_ROUTE[id];
      const matched = matchRoute(
        sample.method,
        sample.path,
        sample.protocol ?? 'http',
        { subscriptionsEnabled: true },
      );
      expect(matched).not.toBeNull();
      expect(matched?.id).toBe(expected.id);
      expect(matched?.upstream).toBe(expected.upstream);
      expect(matched?.upstreamPort).toBe(expected.upstreamPort);
      expect(matched?.auth).toBe(expected.auth);
      expect(matched?.rateLimit).toEqual(expected.rateLimit);
      expect(matched?.maxBodyBytes).toBe(expected.maxBodyBytes);
      expect(matched?.timeoutMs).toBe(expected.timeoutMs);
    },
  );

  describe('SUBSCRIPTIONS_ENABLED flag (off by default)', () => {
    it.each([
      ['GET', '/v1/subscription'],
      ['POST', '/v1/subscription/verify'],
      ['POST', '/v1/subscription/restore'],
      ['GET', '/v1/subscription/status'],
      ['POST', '/webhooks/google'],
    ])(
      'blocks %s %s by default when subscriptionsEnabled is omitted or false',
      (method, path) => {
        expect(matchRoute(method, path, 'http')).toBeNull();
        expect(
          matchRoute(method, path, 'http', { subscriptionsEnabled: false }),
        ).toBeNull();
      },
    );

    it.each([
      ['GET', '/v1/subscription', 'subscription-api'],
      ['POST', '/v1/subscription/verify', 'subscription-api'],
      ['POST', '/v1/subscription/restore', 'subscription-api'],
      ['POST', '/webhooks/google', 'subscription-webhook-google'],
    ])(
      'allows %s %s -> %s when subscriptionsEnabled is true',
      (method, path, expectedId) => {
        const matched = matchRoute(method, path, 'http', {
          subscriptionsEnabled: true,
        });
        expect(matched?.id).toBe(expectedId);
        expect(matched?.upstream).toBe('subscription');
      },
    );

    it('keeps non-subscription and shop routes open when subscriptionsEnabled is false', () => {
      expect(
        matchRoute('POST', '/v1/shop/purchase', 'http', {
          subscriptionsEnabled: false,
        })?.upstream,
      ).toBe('wallet');
      expect(
        matchRoute('GET', '/v1/rooms/rm_1/paths', 'http', {
          subscriptionsEnabled: false,
        })?.upstream,
      ).toBe('room');
      expect(
        matchRoute('GET', '/v1/levels', 'http', {
          subscriptionsEnabled: false,
        })?.upstream,
      ).toBe('progression');
    });
  });

  describe('first-match-wins precedence & specificity', () => {
    it('routes GET /v1/streak and rate-limited POST /v1/streak/freeze to progression (3005)', () => {
      const getStreak = matchRoute('GET', '/v1/streak');
      expect(getStreak?.id).toBe('progression-streak-root');
      expect(getStreak?.upstream).toBe('progression');
      expect(getStreak?.auth).toBe('token');

      const freeze = matchRoute('POST', '/v1/streak/freeze');
      expect(freeze?.id).toBe('progression-streak-freeze');
      expect(freeze?.rateLimit).toEqual({
        bucket: 'streak-freeze',
        limit: 10,
        windowMs: 60_000,
        keyBy: 'user',
      });
    });

    it('routes POST /v1/activities/{id}/appeal to verification (3003) instead of activity (3002)', () => {
      const matched = matchRoute('POST', '/v1/activities/act_42/appeal');
      expect(matched?.upstream).toBe('verification');
      expect(matched?.upstreamPort).toBe(3003);
      expect(matched?.rateLimit.limit).toBe(10);
    });

    it('routes POST /v1/activities with 6 MB body cap and 60s timeout', () => {
      const matched = matchRoute('POST', '/v1/activities');
      expect(matched?.upstream).toBe('activity');
      expect(matched?.upstreamPort).toBe(3002);
      expect(matched?.maxBodyBytes).toBe(ACTIVITY_UPLOAD_MAX_BODY_BYTES);
      expect(matched?.timeoutMs).toBe(ACTIVITY_UPLOAD_TIMEOUT_MS);
      expect(matched?.rateLimit.limit).toBe(30);
    });

    it('routes GET /v1/activities with 64 KB body cap and 15s timeout', () => {
      const matched = matchRoute('GET', '/v1/activities');
      expect(matched?.upstream).toBe('activity');
      expect(matched?.maxBodyBytes).toBe(DEFAULT_MAX_BODY_BYTES);
      expect(matched?.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
      expect(matched?.rateLimit.limit).toBe(30);
    });

    it('routes GET /v1/rooms/by-code/* and POST /v1/rooms/{code}/join as public (10/min per IP)', () => {
      const byCode = matchRoute('GET', '/v1/rooms/by-code/XYZ');
      expect(byCode?.upstream).toBe('room');
      expect(byCode?.auth).toBe('public');
      expect(byCode?.rateLimit).toEqual({
        bucket: 'rooms-public',
        limit: 10,
        windowMs: 60_000,
        keyBy: 'ip',
      });

      const join = matchRoute('POST', '/v1/rooms/XYZ/join');
      expect(join?.upstream).toBe('room');
      expect(join?.auth).toBe('public');
      expect(join?.rateLimit.keyBy).toBe('ip');
      expect(join?.rateLimit.limit).toBe(10);
    });

    it('routes /v1/me/profile to progression and /v1/me/level-access to verification', () => {
      expect(matchRoute('GET', '/v1/me/profile')?.upstream).toBe('progression');
      expect(matchRoute('GET', '/v1/profile/me')?.upstream).toBe('progression');
      const areaRanks = matchRoute('PATCH', '/v1/profile/area-ranks');
      expect(areaRanks?.upstream).toBe('progression');
      expect(areaRanks?.rateLimit.limit).toBe(20);
      const lb = matchRoute('GET', '/v1/leaderboard');
      expect(lb?.upstream).toBe('progression');
      expect(lb?.rateLimit.bucket).toBe('leaderboard');
      expect(lb?.rateLimit.limit).toBe(30);
      expect(matchRoute('GET', '/v1/me/level-access')?.upstream).toBe(
        'verification',
      );
      expect(matchRoute('GET', '/v1/me')?.upstream).toBe('identity');
      expect(matchRoute('POST', '/v1/me/cancel-deletion')?.upstream).toBe(
        'identity',
      );
      expect(matchRoute('POST', '/v1/me/merge-guest')?.upstream).toBe(
        'identity',
      );
      expect(matchRoute('POST', '/v1/me/merge-guest')?.auth).toBe('token');
      expect(matchRoute('GET', '/v1/me/export')?.upstream).toBe('identity');
    });

    it('routes /v1/auth/forgot-password and /reset-password as public rate-limited routes', () => {
      const forgot = matchRoute('POST', '/v1/auth/forgot-password');
      expect(forgot?.id).toBe('identity-auth-forgot-password');
      expect(forgot?.auth).toBe('public');
      expect(forgot?.rateLimit).toEqual({
        bucket: 'identity-auth-password-reset',
        limit: 10,
        windowMs: 60_000,
        keyBy: 'ip',
      });

      const reset = matchRoute('POST', '/v1/auth/reset-password');
      expect(reset?.id).toBe('identity-auth-reset-password');
      expect(reset?.auth).toBe('public');
      expect(reset?.rateLimit.limit).toBe(10);
    });

    it('routes /v1/share-cards config, rate-limited POST /v1/share-cards, eligibility/list/delete, and /s/*', () => {
      const cfg = matchRoute('GET', '/v1/share-cards/config');
      expect(cfg?.id).toBe('share-cards-config');
      expect(cfg?.upstream).toBe('share');
      expect(cfg?.auth).toBe('token');

      const create = matchRoute('POST', '/v1/share-cards');
      expect(create?.id).toBe('share-cards-create');
      expect(create?.rateLimit).toEqual({
        bucket: 'share-cards-create',
        limit: 20,
        windowMs: 60_000,
        keyBy: 'user',
      });

      const elig = matchRoute(
        'GET',
        '/v1/share-cards/eligibility?activity_id=a_1',
      );
      expect(elig?.id).toBe('share-cards-api');
      expect(elig?.auth).toBe('token');

      const del = matchRoute('DELETE', '/v1/share-cards/sh_1');
      expect(del?.id).toBe('share-cards-api');

      const pub = matchRoute('GET', '/s/AbCdEf1234');
      expect(pub?.id).toBe('share-public-redirect');
      expect(pub?.auth).toBe('public');
      expect(pub?.rateLimit.keyBy).toBe('ip');
    });

    it('routes /v1/activities/config and PATCH /v1/activities/:id to activity-service', () => {
      const cfg = matchRoute('GET', '/v1/activities/config');
      expect(cfg?.upstream).toBe('activity');
      expect(cfg?.auth).toBe('token');

      const patch = matchRoute('PATCH', '/v1/activities/a_123');
      expect(patch?.upstream).toBe('activity');
      expect(patch?.auth).toBe('token');
    });

    it('matches query strings cleanly without breaking exact paths', () => {
      const matched = matchRoute('GET', '/v1/config?platform=android');
      expect(matched?.upstream).toBe('config');
      expect(matched?.auth).toBe('public');
    });
  });

  describe('blocked & unlisted routes', () => {
    it.each([
      '/internal',
      '/internal/activities/123',
      '/admin',
      '/admin/users',
      '/metrics',
      '/metrics/prometheus',
      '/webhooks',
      '/webhooks/apple',
      '/webhooks/google/extra',
      '/webhooks/google/',
      '/v1/unknown',
      '/v1/guests/123',
      '/v1/config/extra',
      '/v1/me/unknown',
      '/v1/auth/../internal/secret',
      '/v1/auth/%2e%2e/admin/panel',
      '/rooms/rm_123', // HTTP request to WS-only path must not match HTTP
    ])('returns null (404) for %s', (path) => {
      expect(matchRoute('GET', path, 'http')).toBeNull();
      expect(matchRoute('POST', path, 'http')).toBeNull();
    });

    it('rejects GET /v1/guests (only POST is allowed)', () => {
      expect(matchRoute('GET', '/v1/guests')).toBeNull();
    });

    it('rejects POST /v1/config (only GET is allowed)', () => {
      expect(matchRoute('POST', '/v1/config')).toBeNull();
    });

    it('rejects POST /s/abc (only GET is allowed)', () => {
      expect(matchRoute('POST', '/s/abc')).toBeNull();
    });
  });
});
