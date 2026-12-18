import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';

export type WalletDebitOutcome =
  | { outcome: 'ok'; ledger_id: string; balance: number; replayed: boolean }
  | { outcome: 'insufficient_coins' }
  | { outcome: 'rejected'; status: number; code?: string; message: string }
  | { outcome: 'unknown'; reason: string };

export type WalletRefundOutcome =
  | { outcome: 'ok'; ledger_id: string; balance: number; replayed: boolean }
  | { outcome: 'failed'; status?: number; reason: string };

interface WalletHttpBody {
  data?: {
    ledger_id?: string;
    balance?: number;
    replayed?: boolean;
  };
  error?: {
    code?: string;
    message?: string;
  } | null;
  ledger_id?: string;
  balance?: number;
  replayed?: boolean;
}

@Injectable()
export class WalletClient {
  private readonly logger = new Logger(WalletClient.name);

  constructor(private readonly config: AppConfig) {}

  async debit(params: {
    owner_id: string;
    amount: number;
    ref_id: string;
    idempotency_key: string;
    trace_id?: string;
  }): Promise<WalletDebitOutcome> {
    const url = `${this.config.walletServiceUrl}/internal/debit`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Internal-Token': this.config.walletToken,
          'Idempotency-Key': params.idempotency_key,
          ...(params.trace_id ? { 'X-Trace-Id': params.trace_id } : {}),
        },
        body: JSON.stringify({
          owner_id: params.owner_id,
          owner_type: 'user',
          amount: params.amount,
          reason: 'level_skip',
          ref_id: params.ref_id,
          idempotency_key: params.idempotency_key,
        }),
        signal: AbortSignal.timeout(this.config.httpClientTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn({ ref_id: params.ref_id, err: msg }, 'Wallet debit HTTP call failed');
      return { outcome: 'unknown', reason: msg };
    }

    let parsed: WalletHttpBody | null = null;
    try {
      parsed = (await response.json()) as WalletHttpBody;
    } catch {
      parsed = null;
    }

    if (response.ok) {
      const payload = parsed?.data ?? parsed;
      const ledgerId = payload?.ledger_id;
      if (typeof ledgerId !== 'string' || ledgerId.length === 0) {
        return { outcome: 'unknown', reason: 'Wallet debit response missing ledger_id' };
      }
      return {
        outcome: 'ok',
        ledger_id: ledgerId,
        balance: Number(payload?.balance ?? 0),
        replayed: Boolean(payload?.replayed),
      };
    }

    const errCode = parsed?.error?.code;
    const errMsg = parsed?.error?.message ?? `Wallet debit HTTP ${response.status}`;

    if (response.status === 409 || response.status === 402 || errCode === 'INSUFFICIENT_COINS') {
      if (!errCode || errCode === 'INSUFFICIENT_COINS') {
        return { outcome: 'insufficient_coins' };
      }
    }

    if (response.status >= 500 || response.status === 429) {
      this.logger.warn(
        { ref_id: params.ref_id, status: response.status, errCode },
        'Wallet debit returned transient error',
      );
      return { outcome: 'unknown', reason: errMsg };
    }

    return {
      outcome: 'rejected',
      status: response.status,
      code: errCode,
      message: errMsg,
    };
  }

  async refund(params: {
    owner_id: string;
    ref_id: string;
    amount: number;
    idempotency_key: string;
    trace_id?: string;
  }): Promise<WalletRefundOutcome> {
    const url = `${this.config.walletServiceUrl}/internal/refund`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Internal-Token': this.config.walletToken,
          'Idempotency-Key': params.idempotency_key,
          ...(params.trace_id ? { 'X-Trace-Id': params.trace_id } : {}),
        },
        body: JSON.stringify({
          owner_id: params.owner_id,
          owner_type: 'user',
          ref_id: params.ref_id,
          amount: params.amount,
          idempotency_key: params.idempotency_key,
        }),
        signal: AbortSignal.timeout(this.config.httpClientTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn({ ref_id: params.ref_id, err: msg }, 'Wallet refund HTTP call failed');
      return { outcome: 'failed', reason: msg };
    }

    let parsed: WalletHttpBody | null = null;
    try {
      parsed = (await response.json()) as WalletHttpBody;
    } catch {
      parsed = null;
    }

    if (response.ok) {
      const payload = parsed?.data ?? parsed;
      return {
        outcome: 'ok',
        ledger_id: payload?.ledger_id ?? '',
        balance: Number(payload?.balance ?? 0),
        replayed: Boolean(payload?.replayed),
      };
    }

    const reason = parsed?.error?.message ?? `Wallet refund HTTP ${response.status}`;
    this.logger.warn(
      { ref_id: params.ref_id, status: response.status, reason },
      'Wallet refund failed',
    );
    return { outcome: 'failed', status: response.status, reason };
  }

  async useConsumable(params: {
    owner_id: string;
    item_id: string;
    quantity?: number;
    ref_id?: string;
    idempotency_key: string;
    reason?: string;
    trace_id?: string;
  }): Promise<
    { outcome: 'ok'; remaining_quantity: number } | { outcome: 'failed'; reason: string }
  > {
    const url = `${this.config.walletServiceUrl}/internal/consumables/use`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Internal-Token': this.config.walletToken,
          'Idempotency-Key': params.idempotency_key,
          ...(params.trace_id ? { 'X-Trace-Id': params.trace_id } : {}),
        },
        body: JSON.stringify({
          owner_id: params.owner_id,
          item_id: params.item_id,
          quantity: params.quantity ?? 1,
          ref_id: params.ref_id,
          idempotency_key: params.idempotency_key,
          reason: params.reason ?? 'streak_freeze_applied',
        }),
        signal: AbortSignal.timeout(this.config.httpClientTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        { owner_id: params.owner_id, item_id: params.item_id, err: msg },
        'Wallet consumable use HTTP call failed',
      );
      return { outcome: 'failed', reason: msg };
    }

    if (response.ok) {
      let remaining = 0;
      try {
        const body = (await response.json()) as { data?: { remaining_quantity?: number } };
        remaining = Number(body?.data?.remaining_quantity ?? 0);
      } catch {
        remaining = 0;
      }
      return { outcome: 'ok', remaining_quantity: remaining };
    }

    const reason = `Wallet consumable use HTTP ${response.status}`;
    this.logger.warn(
      { owner_id: params.owner_id, item_id: params.item_id, status: response.status },
      reason,
    );
    return { outcome: 'failed', reason };
  }
}
