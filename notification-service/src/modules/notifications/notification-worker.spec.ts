import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import { MetricsService } from '../../common/metrics/metrics.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { PushProvider, PushSendResult } from '../push/push-provider.interface';
import { NotificationWorkerService } from './notification-worker.service';

describe('NotificationWorkerService (unit)', () => {
  const makeRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'ntf_1',
    subject_id: 'usr_1',
    kind: 'activity.verified',
    event_id: 'ev_1',
    payload: {
      title: 'ChaloBhaage',
      body: 'Run verified',
      data: { kind: 'activity.verified', activity_id: 'act_1' },
    },
    state: 'queued',
    attempts: 0,
    last_error: null,
    next_attempt_at: new Date(),
    created_at: new Date(),
    updated_at: new Date(),
    sent_at: null,
    ...overrides,
  });

  const makeHarness = (opts: {
    rows: Array<ReturnType<typeof makeRow>>;
    pref: { push_enabled: boolean } | null;
    tokens: Array<{ id: string; token: string; platform: string }>;
    sendFn: jest.Mock<Promise<PushSendResult>>;
    maxAttempts?: number;
  }) => {
    const updatedNotifications: Array<Record<string, unknown>> = [];
    const disabledTokenIds: string[] = [];

    const tx = {
      $queryRaw: jest.fn(async () => opts.rows),
      notificationPref: {
        findUnique: jest.fn(async () => opts.pref),
      },
      deviceToken: {
        findMany: jest.fn(async () => opts.tokens),
        updateMany: jest.fn(async (args: { where: { id: string } }) => {
          disabledTokenIds.push(args.where.id);
          return { count: 1 };
        }),
      },
      notification: {
        update: jest.fn(async (args: { data: Record<string, unknown> }) => {
          updatedNotifications.push(args.data);
          return args.data;
        }),
      },
    };

    const txHelper = {
      runInTransaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as TransactionHelper;

    const appConfig = new AppConfig(
      new ConfigService({
        DATABASE_URL: 'postgresql://localhost/db',
        RABBITMQ_URL: 'amqp://localhost',
        IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
        INTERNAL_API_TOKEN: 'test-internal-token-12345',
        MAX_DELIVERY_ATTEMPTS: String(opts.maxAttempts ?? 5),
        WORKER_RETRY_BASE_MS: '100',
        WORKER_RETRY_MAX_MS: '5000',
      }),
    );

    const provider: PushProvider = { send: opts.sendFn };
    const worker = new NotificationWorkerService(
      txHelper,
      appConfig,
      new MetricsService(),
      provider,
    );

    return { worker, updatedNotifications, disabledTokenIds };
  };

  it('marks notification skipped when push_enabled is false and never calls PushProvider', async () => {
    const sendFn = jest.fn();
    const { worker, updatedNotifications } = makeHarness({
      rows: [makeRow()],
      pref: { push_enabled: false },
      tokens: [{ id: 'dt_1', token: 'tok_1', platform: 'android' }],
      sendFn,
    });

    const processed = await worker.processBatch();
    expect(processed).toBe(1);
    expect(sendFn).not.toHaveBeenCalled();
    expect(updatedNotifications[0]?.state).toBe('skipped');
  });

  it('marks notification skipped when subject has no active device tokens', async () => {
    const sendFn = jest.fn();
    const { worker, updatedNotifications } = makeHarness({
      rows: [makeRow()],
      pref: null,
      tokens: [],
      sendFn,
    });

    await worker.processBatch();
    expect(sendFn).not.toHaveBeenCalled();
    expect(updatedNotifications[0]?.state).toBe('skipped');
  });

  it('disables invalid tokens and marks sent if another active token succeeds', async () => {
    const sendFn = jest
      .fn<Promise<PushSendResult>, []>()
      .mockResolvedValueOnce({ status: 'invalid_token', error: 'UNREGISTERED: stale_tok_1' })
      .mockResolvedValueOnce({ status: 'sent', messageId: 'msg_2' });

    const { worker, updatedNotifications, disabledTokenIds } = makeHarness({
      rows: [makeRow()],
      pref: { push_enabled: true },
      tokens: [
        { id: 'dt_1', token: 'stale_tok_1', platform: 'android' },
        { id: 'dt_2', token: 'good_tok_2', platform: 'ios' },
      ],
      sendFn,
    });

    await worker.processBatch();
    expect(disabledTokenIds).toEqual(['dt_1']);
    expect(updatedNotifications[0]?.state).toBe('sent');
    expect(updatedNotifications[0]?.attempts).toBe(1);
  });

  it('schedules exponential backoff on retryable_error and marks failed at attempt 5 without leaking token or payload', async () => {
    const secretToken = 'super_secret_fcm_token_999';
    const sendFn = jest.fn<Promise<PushSendResult>, []>().mockResolvedValue({
      status: 'retryable_error',
      error: `UNAVAILABLE: failed for ${secretToken} Run verified`,
    });

    const retryHarness = makeHarness({
      rows: [makeRow({ attempts: 1 })],
      pref: { push_enabled: true },
      tokens: [{ id: 'dt_1', token: secretToken, platform: 'android' }],
      sendFn,
    });

    await retryHarness.worker.processBatch();
    expect(retryHarness.updatedNotifications[0]?.state).toBe('queued');
    expect(retryHarness.updatedNotifications[0]?.attempts).toBe(2);
    expect(retryHarness.updatedNotifications[0]?.last_error).toBe('retryable_error:unavailable');
    expect(String(retryHarness.updatedNotifications[0]?.last_error)).not.toContain(secretToken);
    expect(String(retryHarness.updatedNotifications[0]?.last_error)).not.toContain('Run verified');

    const failHarness = makeHarness({
      rows: [makeRow({ attempts: 4 })],
      pref: { push_enabled: true },
      tokens: [{ id: 'dt_1', token: secretToken, platform: 'android' }],
      sendFn,
    });

    await failHarness.worker.processBatch();
    expect(failHarness.updatedNotifications[0]?.state).toBe('failed');
    expect(failHarness.updatedNotifications[0]?.attempts).toBe(5);
    expect(failHarness.updatedNotifications[0]?.last_error).toBe('retryable_error:unavailable');
  });
});
