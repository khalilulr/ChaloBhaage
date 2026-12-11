import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import { MS_PER_DAY, SubscriptionStatus } from '../../domain';
import {
  StoreVerifier,
  VerifiedSubscription,
  VerifyReceiptInput,
} from './store-verifier.interface';

const FAKE_TOKEN_REGEX = /^fake:(active|grace|expired|cancelled|refunded):(-?\d+)$/;
const MAX_DAYS = 36500;

@Injectable()
export class FakeVerifier implements StoreVerifier {
  async verify(input: VerifyReceiptInput): Promise<VerifiedSubscription> {
    const productId = input.product_id?.trim() ?? '';
    if (productId.length === 0) {
      throw AppException.receiptInvalid('product_id must not be empty.');
    }

    const token = input.purchase_token?.trim() ?? '';
    const match = FAKE_TOKEN_REGEX.exec(token);
    if (!match) {
      throw AppException.receiptInvalid(
        'Invalid fake purchase token. Expected format fake:<status>:<days>.',
      );
    }

    const status = match[1] as SubscriptionStatus;
    const days = Number(match[2]);
    if (!Number.isSafeInteger(days) || Math.abs(days) > MAX_DAYS) {
      throw AppException.receiptInvalid('Fake purchase token days out of range.');
    }

    const now = input.now ?? new Date();
    const currentPeriodEnd = new Date(now.getTime() + days * MS_PER_DAY);
    const autoRenew = status === 'active' || status === 'grace';
    const digest = createHash('sha256')
      .update(`${input.store}:${token}`, 'utf8')
      .digest('hex')
      .slice(0, 24);
    const originalTxnId = `fake_txn_${digest}`;

    return {
      store: input.store,
      product_id: productId,
      original_txn_id: originalTxnId,
      status,
      current_period_end: currentPeriodEnd,
      auto_renew: autoRenew,
      raw: {
        mode: 'fake',
        store: input.store,
        product_id: productId,
        token,
        parsed_status: status,
        parsed_days: days,
        verified_at: now.toISOString(),
        original_txn_id: originalTxnId,
        current_period_end: currentPeriodEnd.toISOString(),
        auto_renew: autoRenew,
      },
    };
  }
}
