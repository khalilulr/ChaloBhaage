import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { MS_PER_DAY } from '../../domain';
import { ProcessedEventsService } from '../events/processed-events.service';
import { SubscriptionPersistenceService } from '../subscriptions/subscription-persistence.service';
import { AppleVerifier } from '../verifiers/apple.verifier';
import { FakeVerifier } from '../verifiers/fake.verifier';
import { GooglePlayVerifier } from '../verifiers/google-play.verifier';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

describe('WebhooksController & WebhooksService', () => {
  const config = {
    webhookSecret: 'super-secret-webhook-value',
    storeMode: 'fake',
  } as AppConfig;

  it('checks X-Webhook-Secret first (before body validation) and returns 501 for Apple webhook', async () => {
    const webhooksService = {
      handleGoogleWebhook: jest.fn(),
    } as unknown as WebhooksService;
    const controller = new WebhooksController(config, webhooksService);

    await expect(controller.handleGoogle({ invalid: true }, undefined)).rejects.toMatchObject({
      code: ErrorCode.UNAUTHENTICATED,
    });
    await expect(controller.handleGoogle({ invalid: true }, 'wrong-secret')).rejects.toMatchObject({
      code: ErrorCode.UNAUTHENTICATED,
    });
    expect(webhooksService.handleGoogleWebhook).not.toHaveBeenCalled();

    try {
      await controller.handleApple();
      fail('Expected NOT_IMPLEMENTED');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.NOT_IMPLEMENTED);
      expect((err as AppException).getStatus()).toBe(501);
    }
  });

  it('rejects malformed Pub/Sub envelopes with 400 and ignores valid Pub/Sub envelopes without subscriptionNotification (200)', async () => {
    const seen = new Set<string>();
    const processedEvents = {
      exists: jest.fn(async (id: string) => seen.has(id)),
      runOnce: jest.fn(async (id: string, fn: (tx: unknown) => Promise<unknown>) => {
        if (seen.has(id)) return { executed: false };
        seen.add(id);
        return { executed: true, result: await fn({}) };
      }),
    } as unknown as ProcessedEventsService;

    const resolver = new StoreVerifierResolver(
      config,
      new FakeVerifier(),
      {} as GooglePlayVerifier,
      new AppleVerifier(),
    );
    const persistence = {
      upsertSubscriptionAndRecomputeInTx: jest.fn(),
    } as unknown as SubscriptionPersistenceService;
    const controller = new WebhooksController(
      config,
      new WebhooksService(processedEvents, resolver, persistence),
    );

    // Malformed envelopes -> 400
    for (const badBody of [
      {},
      { message: {} },
      { message: { messageId: 'm1', data: 'not-valid-json-base64!!!' } },
      {
        message: {
          messageId: 'm2',
          data: Buffer.from(JSON.stringify({ subscriptionNotification: {} })).toString('base64'),
        },
      },
    ]) {
      try {
        await controller.handleGoogle(badBody, 'super-secret-webhook-value');
        fail('Expected 400 BAD_REQUEST');
      } catch (err) {
        expect(err).toBeInstanceOf(AppException);
        expect((err as AppException).getStatus()).toBe(400);
      }
    }

    // Valid Pub/Sub envelope with testNotification -> 200 ignored
    const testNotif = await controller.handleGoogle(
      {
        message: {
          messageId: 'msg_test_1',
          data: Buffer.from(JSON.stringify({ testNotification: { version: '1.0' } })).toString(
            'base64',
          ),
        },
      },
      'super-secret-webhook-value',
    );
    expect(testNotif).toEqual({
      received: true,
      duplicate: false,
      applied: false,
      ignored: true,
      reason: 'test_notification',
    });

    // Valid Pub/Sub envelope without subscriptionNotification -> 200 ignored
    const otherNotif = await controller.handleGoogle(
      {
        message: {
          messageId: 'msg_other_1',
          data: Buffer.from(
            JSON.stringify({ oneTimeProductNotification: { sku: 'coins_100' } }),
          ).toString('base64'),
        },
      },
      'super-secret-webhook-value',
    );
    expect(otherNotif).toEqual({
      received: true,
      duplicate: false,
      applied: false,
      ignored: true,
      reason: 'no_subscription_notification',
    });
  });

  it('processes Google Pub/Sub webhook once, re-verifies with store, and skips duplicate notification id', async () => {
    const seenEvents = new Set<string>();
    const fakeVerifier = new FakeVerifier();
    const initial = await fakeVerifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: 'fake:active:30',
    });

    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      subscription: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sub_1',
          user_id: 'u_1',
          original_txn_id: initial.original_txn_id,
          status: 'active',
          current_period_end: new Date(Date.now() + 30 * MS_PER_DAY),
        }),
      },
    };

    const processedEvents = {
      exists: jest.fn(async (id: string) => seenEvents.has(id)),
      runOnce: jest.fn(async (id: string, fn: (t: unknown) => Promise<unknown>) => {
        if (seenEvents.has(id)) {
          return { executed: false };
        }
        seenEvents.add(id);
        return { executed: true, result: await fn(tx) };
      }),
    } as unknown as ProcessedEventsService;

    const persistence = {
      upsertSubscriptionAndRecomputeInTx: jest.fn().mockResolvedValue({
        subscription: { id: 'sub_1' },
        recompute: { premium: true, premium_until: new Date(), event_emitted: false },
      }),
    } as unknown as SubscriptionPersistenceService;

    const resolver = new StoreVerifierResolver(
      config,
      fakeVerifier,
      {} as GooglePlayVerifier,
      new AppleVerifier(),
    );
    const service = new WebhooksService(processedEvents, resolver, persistence);
    const controller = new WebhooksController(config, service);

    const pubsubData = Buffer.from(
      JSON.stringify({
        subscriptionNotification: {
          notificationType: 2,
          subscriptionId: 'pro_monthly',
          purchaseToken: 'fake:active:30',
        },
      }),
      'utf8',
    ).toString('base64');

    const payload = {
      message: {
        messageId: 'notif_123',
        data: pubsubData,
      },
    };

    const first = await controller.handleGoogle(payload, 'super-secret-webhook-value', 'tr_wh1');
    expect(first).toEqual({
      received: true,
      duplicate: false,
      applied: true,
      user_id: 'u_1',
      premium: true,
    });
    expect(persistence.upsertSubscriptionAndRecomputeInTx).toHaveBeenCalledTimes(1);

    const second = await controller.handleGoogle(payload, 'super-secret-webhook-value', 'tr_wh1');
    expect(second).toEqual({
      received: true,
      duplicate: true,
      applied: false,
    });
    expect(persistence.upsertSubscriptionAndRecomputeInTx).toHaveBeenCalledTimes(1);
  });
});
