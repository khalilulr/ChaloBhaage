export type UpstreamService =
  | 'identity'
  | 'activity'
  | 'verification'
  | 'wallet'
  | 'progression'
  | 'room'
  | 'share'
  | 'subscription'
  | 'config'
  | 'notification';

export type HttpMethod =
  'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD' | '*';
export type RouteProtocol = 'http' | 'ws';
export type AuthMode = 'public' | 'token';
export type RateLimitKeyBy = 'ip' | 'user';

export interface RouteRateLimit {
  bucket: string;
  limit: number;
  windowMs: number;
  keyBy: RateLimitKeyBy;
}

export interface RouteEntry {
  id: string;
  protocol: RouteProtocol;
  methods: readonly HttpMethod[];
  pattern: string;
  upstream: UpstreamService;
  upstreamPort: number;
  auth: AuthMode;
  rateLimit: RouteRateLimit;
  maxBodyBytes: number;
  timeoutMs: number;
}

export const KB = 1024;
export const MB = 1024 * 1024;

export const DEFAULT_MAX_BODY_BYTES = 64 * KB;
export const ACTIVITY_UPLOAD_MAX_BODY_BYTES = 6 * MB;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const ACTIVITY_UPLOAD_TIMEOUT_MS = 60_000;
export const DEFAULT_WINDOW_MS = 60_000;

export const BLOCKED_PREFIXES = ['/internal', '/admin', '/metrics'] as const;

const defaultUserLimit = (bucket: string): RouteRateLimit => ({
  bucket,
  limit: 60,
  windowMs: DEFAULT_WINDOW_MS,
  keyBy: 'user',
});

const publicIpLimit = (bucket: string, limit = 60): RouteRateLimit => ({
  bucket,
  limit,
  windowMs: DEFAULT_WINDOW_MS,
  keyBy: 'ip',
});

/**
 * Canonical gateway route table.
 * Evaluated top-to-bottom: FIRST MATCH WINS.
 * Unlisted routes return 404. /internal, /admin, /metrics are always blocked.
 */
export const ROUTE_TABLE: readonly RouteEntry[] = [
  {
    id: 'identity-guests-create',
    protocol: 'http',
    methods: ['POST'],
    pattern: '/v1/guests',
    upstream: 'identity',
    upstreamPort: 3001,
    auth: 'public',
    rateLimit: publicIpLimit('identity-auth', 20),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'identity-auth',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/auth/*',
    upstream: 'identity',
    upstreamPort: 3001,
    auth: 'public',
    rateLimit: publicIpLimit('identity-auth', 20),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'identity-me',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/me',
    upstream: 'identity',
    upstreamPort: 3001,
    auth: 'token',
    rateLimit: defaultUserLimit('identity-me'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'identity-me-export',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/me/export',
    upstream: 'identity',
    upstreamPort: 3001,
    auth: 'token',
    rateLimit: defaultUserLimit('identity-me'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-me-profile',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/me/profile',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: defaultUserLimit('progression'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-profile-area-ranks',
    protocol: 'http',
    methods: ['PATCH'],
    pattern: '/v1/profile/area-ranks',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: {
      bucket: 'profile-area-ranks',
      limit: 20,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-profile-me',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/profile/me',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: defaultUserLimit('progression'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-me-badges',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/me/badges*',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: defaultUserLimit('progression'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-levels',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/levels*',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: defaultUserLimit('progression'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-leaderboard',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/leaderboard',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: {
      bucket: 'leaderboard',
      limit: 30,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-streak-root',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/streak',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: defaultUserLimit('progression'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-streak-freeze',
    protocol: 'http',
    methods: ['POST'],
    pattern: '/v1/streak/freeze',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: {
      bucket: 'streak-freeze',
      limit: 10,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'progression-streak',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/streak/*',
    upstream: 'progression',
    upstreamPort: 3005,
    auth: 'token',
    rateLimit: defaultUserLimit('progression'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'verification-me-level-access',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/me/level-access',
    upstream: 'verification',
    upstreamPort: 3003,
    auth: 'token',
    rateLimit: defaultUserLimit('verification-level-access'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'verification-appeals',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/appeals*',
    upstream: 'verification',
    upstreamPort: 3003,
    auth: 'token',
    rateLimit: {
      bucket: 'appeals',
      limit: 10,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'verification-activity-appeal',
    protocol: 'http',
    methods: ['POST'],
    pattern: '/v1/activities/{id}/appeal',
    upstream: 'verification',
    upstreamPort: 3003,
    auth: 'token',
    rateLimit: {
      bucket: 'appeals',
      limit: 10,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'activity-upload',
    protocol: 'http',
    methods: ['POST'],
    pattern: '/v1/activities',
    upstream: 'activity',
    upstreamPort: 3002,
    auth: 'token',
    rateLimit: {
      bucket: 'activities',
      limit: 30,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: ACTIVITY_UPLOAD_MAX_BODY_BYTES,
    timeoutMs: ACTIVITY_UPLOAD_TIMEOUT_MS,
  },
  {
    id: 'activity-other',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/activities*',
    upstream: 'activity',
    upstreamPort: 3002,
    auth: 'token',
    rateLimit: {
      bucket: 'activities',
      limit: 30,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'wallet-main',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/wallet*',
    upstream: 'wallet',
    upstreamPort: 3004,
    auth: 'token',
    rateLimit: defaultUserLimit('wallet'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'wallet-shop-equip',
    protocol: 'http',
    methods: ['PUT'],
    pattern: '/v1/shop/owned/{item_id}/equip',
    upstream: 'wallet',
    upstreamPort: 3004,
    auth: 'token',
    rateLimit: defaultUserLimit('wallet'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'wallet-shop',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/shop*',
    upstream: 'wallet',
    upstreamPort: 3004,
    auth: 'token',
    rateLimit: defaultUserLimit('wallet'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'room-config',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/rooms/config',
    upstream: 'room',
    upstreamPort: 3006,
    auth: 'public',
    rateLimit: publicIpLimit('rooms-config', 60),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'room-lookup',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/rooms/lookup',
    upstream: 'room',
    upstreamPort: 3006,
    auth: 'public',
    rateLimit: {
      bucket: 'rooms-lookup',
      limit: 20,
      windowMs: DEFAULT_WINDOW_MS,
      keyBy: 'user',
    },
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'room-by-code',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/rooms/by-code/*',
    upstream: 'room',
    upstreamPort: 3006,
    auth: 'public',
    rateLimit: publicIpLimit('rooms-public', 10),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'room-join',
    protocol: 'http',
    methods: ['POST'],
    pattern: '/v1/rooms/{code}/join',
    upstream: 'room',
    upstreamPort: 3006,
    auth: 'public',
    rateLimit: publicIpLimit('rooms-public', 10),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'room-other',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/rooms*',
    upstream: 'room',
    upstreamPort: 3006,
    auth: 'token',
    rateLimit: defaultUserLimit('room'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'room-websocket',
    protocol: 'ws',
    methods: ['GET'],
    pattern: '/rooms/*',
    upstream: 'room',
    upstreamPort: 3006,
    auth: 'token',
    rateLimit: defaultUserLimit('room-ws'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'share-api',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/shares*',
    upstream: 'share',
    upstreamPort: 3007,
    auth: 'token',
    rateLimit: defaultUserLimit('share'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'share-public-redirect',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/s/*',
    upstream: 'share',
    upstreamPort: 3007,
    auth: 'public',
    rateLimit: publicIpLimit('share-public', 120),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'subscription-api',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/subscription*',
    upstream: 'subscription',
    upstreamPort: 3008,
    auth: 'token',
    rateLimit: defaultUserLimit('subscription'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'subscription-webhook-google',
    protocol: 'http',
    methods: ['*'],
    pattern: '/webhooks/google',
    upstream: 'subscription',
    upstreamPort: 3008,
    auth: 'public',
    rateLimit: publicIpLimit('webhooks-google', 60),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'config-public',
    protocol: 'http',
    methods: ['GET'],
    pattern: '/v1/config',
    upstream: 'config',
    upstreamPort: 3009,
    auth: 'public',
    rateLimit: publicIpLimit('config', 60),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'notification-devices',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/devices*',
    upstream: 'notification',
    upstreamPort: 3010,
    auth: 'token',
    rateLimit: defaultUserLimit('notification'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
  {
    id: 'notification-prefs',
    protocol: 'http',
    methods: ['*'],
    pattern: '/v1/notification-prefs',
    upstream: 'notification',
    upstreamPort: 3010,
    auth: 'token',
    rateLimit: defaultUserLimit('notification'),
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  },
];
