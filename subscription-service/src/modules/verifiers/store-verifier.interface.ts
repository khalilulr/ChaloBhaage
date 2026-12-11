import { PurchaseStore, SubscriptionStatus } from '../../domain';

export interface VerifyReceiptInput {
  store: PurchaseStore;
  product_id: string;
  purchase_token: string;
  now?: Date;
}

export interface VerifiedSubscription {
  store: PurchaseStore;
  product_id: string;
  original_txn_id: string;
  status: SubscriptionStatus;
  current_period_end: Date;
  auto_renew: boolean;
  raw: Record<string, unknown>;
}

export interface StoreVerifier {
  verify(input: VerifyReceiptInput): Promise<VerifiedSubscription>;
}
