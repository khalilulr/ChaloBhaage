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

  async getConsumableInventory(params: {
    item_id: string;
    owner_id?: string;
    trace_id?: string;
  }): Promise<
    | {
        ok: true;
        shop_item_id: string;
        price: number;
        is_active: boolean;
        available: number;
      }
    | { ok: false; reason: string }
  > {
    const query = params.owner_id ? `?owner_id=${encodeURIComponent(params.owner_id)}` : '';
    const url = `${this.config.walletServiceUrl}/internal/consumables/${encodeURIComponent(params.item_id)}/inventory${query}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Internal-Token': this.config.walletToken,
          ...(params.trace_id ? { 'X-Trace-Id': params.trace_id } : {}),
        },
        signal: AbortSignal.timeout(this.config.httpClientTimeoutMs),
      });
      if (!response.ok) {
        return { ok: false, reason: `Wallet inventory HTTP ${response.status}` };
      }
      const body = (await response.json()) as {
        data?: {
          shop_item_id?: string;
          price?: number;
          is_active?: boolean;
          available?: number;
        };
      };
      const payload = body?.data;
      if (typeof payload?.shop_item_id !== 'string' || typeof payload?.price !== 'number') {
        return { ok: false, reason: 'Malformed wallet inventory response' };
      }
      return {
        ok: true,
        shop_item_id: payload.shop_item_id,
        price: Number(payload.price),
        is_active: Boolean(payload.is_active),
        available: Number(payload.available ?? 0),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn({ item_id: params.item_id, err: msg }, 'Wallet inventory lookup failed');
      return { ok: false, reason: msg };
    }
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
    | { outcome: 'ok'; usage_id: string; remaining_quantity: number; replayed: boolean }
    | { outcome: 'insufficient_consumables' }
    | { outcome: 'rejected'; status: number; code?: string; message: string }
    | { outcome: 'unavailable'; reason: string }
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
      return { outcome: 'unavailable', reason: msg };
    }

    let parsed: {
      data?: { usage_id?: string; remaining_quantity?: number; replayed?: boolean };
      error?: { code?: string; message?: string } | null;
    } | null = null;
    try {
      parsed = (await response.json()) as {
        data?: { usage_id?: string; remaining_quantity?: number; replayed?: boolean };
        error?: { code?: string; message?: string } | null;
      };
    } catch {
      parsed = null;
    }

    if (response.ok) {
      return {
        outcome: 'ok',
        usage_id: parsed?.data?.usage_id ?? '',
        remaining_quantity: Number(parsed?.data?.remaining_quantity ?? 0),
        replayed: Boolean(parsed?.data?.replayed),
      };
    }

    const code = parsed?.error?.code;
    const message = parsed?.error?.message ?? `Wallet consumable use HTTP ${response.status}`;
    if (code === 'INSUFFICIENT_CONSUMABLES') {
      return { outcome: 'insufficient_consumables' };
    }
    if (response.status >= 500 || response.status === 429) {
      return { outcome: 'unavailable', reason: message };
    }
    this.logger.warn(
      { owner_id: params.owner_id, item_id: params.item_id, status: response.status, code },
      message,
    );
    return { outcome: 'rejected', status: response.status, code, message };
  }

  async releaseConsumable(params: {
    idempotency_key: string;
    reason?: string;
    trace_id?: string;
  }): Promise<{ ok: boolean }> {
    const url = `${this.config.walletServiceUrl}/internal/consumables/release`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Internal-Token': this.config.walletToken,
          'Idempotency-Key': params.idempotency_key,
          ...(params.trace_id ? { 'X-Trace-Id': params.trace_id } : {}),
        },
        body: JSON.stringify({
          idempotency_key: params.idempotency_key,
          reason: params.reason ?? 'progression_tx_rollback',
        }),
        signal: AbortSignal.timeout(this.config.httpClientTimeoutMs),
      });
      return { ok: response.ok };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { idempotency_key: params.idempotency_key, err: msg },
        'Compensating consumable release call failed',
      );
      return { ok: false };
    }
  }
}
