import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { MS_PER_DAY, SubscriptionStatus } from '../../domain';
import { AppleVerifier } from './apple.verifier';
import { FakeVerifier } from './fake.verifier';
import { GooglePlayVerifier } from './google-play.verifier';
import { StoreVerifierResolver } from './store-verifier.resolver';

describe('Store Verifiers (Fake & Apple stub)', () => {
  const fakeVerifier = new FakeVerifier();
  const appleVerifier = new AppleVerifier();
  const now = new Date('2026-12-09T12:00:00.000Z');

  it.each<[SubscriptionStatus, number, boolean]>([
    ['active', 30, true],
    ['grace', 7, true],
    ['expired', -5, false],
    ['cancelled', 10, false],
    ['refunded', 0, false],
  ])('FakeVerifier parses fake:%s:%d correctly', async (status, days, expectedAutoRenew) => {
    const res = await fakeVerifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: `fake:${status}:${days}`,
      now,
    });

    expect(res.store).toBe('google');
    expect(res.product_id).toBe('pro_monthly');
    expect(res.status).toBe(status);
    expect(res.auto_renew).toBe(expectedAutoRenew);
    expect(res.current_period_end.getTime()).toBe(now.getTime() + days * MS_PER_DAY);
    expect(res.original_txn_id).toMatch(/^fake_txn_[a-f0-9]{24}$/);
    expect(res.raw).toMatchObject({ mode: 'fake', parsed_status: status, parsed_days: days });
  });

  it('FakeVerifier derives deterministic original_txn_id per store and token', async () => {
    const a = await fakeVerifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: 'fake:active:30',
      now,
    });
    const b = await fakeVerifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: 'fake:active:30',
      now,
    });
    const c = await fakeVerifier.verify({
      store: 'google',
      product_id: 'pro_monthly',
      purchase_token: 'fake:active:60',
      now,
    });

    expect(a.original_txn_id).toBe(b.original_txn_id);
    expect(a.original_txn_id).not.toBe(c.original_txn_id);
  });

  it.each([
    '',
    'invalid',
    'fake:active',
    'fake:unknown:30',
    'fake:active:abc',
    'fake:active:30:extra',
    'fake:active:999999',
  ])('FakeVerifier rejects malformed token %p with RECEIPT_INVALID (422)', async (token) => {
    try {
      await fakeVerifier.verify({
        store: 'google',
        product_id: 'pro_monthly',
        purchase_token: token,
        now,
      });
      fail('Expected RECEIPT_INVALID');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.RECEIPT_INVALID);
      expect((err as AppException).getStatus()).toBe(422);
    }
  });

  it('AppleVerifier throws NOT_IMPLEMENTED (501)', async () => {
    try {
      await appleVerifier.verify({
        store: 'apple',
        product_id: 'pro_monthly',
        purchase_token: 'apple_receipt_data',
      });
      fail('Expected NOT_IMPLEMENTED');
    } catch (err) {
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).code).toBe(ErrorCode.NOT_IMPLEMENTED);
      expect((err as AppException).getStatus()).toBe(501);
    }
  });

  it('StoreVerifierResolver routes google->FakeVerifier in fake mode and apple->AppleVerifier', () => {
    const config = { storeMode: 'fake' } as AppConfig;
    const googlePlay = {} as GooglePlayVerifier;
    const resolver = new StoreVerifierResolver(config, fakeVerifier, googlePlay, appleVerifier);

    expect(resolver.resolve('google')).toBe(fakeVerifier);
    expect(resolver.resolve('apple')).toBe(appleVerifier);
  });
});
