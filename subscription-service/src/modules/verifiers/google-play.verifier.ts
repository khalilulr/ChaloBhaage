import { createHash } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { SubscriptionStatus } from '../../domain';
import {
  GOOGLE_ACCESS_TOKEN_PROVIDER,
  GoogleAccessTokenProvider,
} from './google-access-token.provider';
import {
  GOOGLE_HTTP_CLIENT,
  GoogleHttpClient,
  GoogleHttpResponse,
  GoogleHttpTimeoutError,
} from './google-http.client';
import {
  StoreVerifier,
  VerifiedSubscription,
  VerifyReceiptInput,
} from './store-verifier.interface';

const GOOGLE_PLAY_TIMEOUT_MS = 5000;
const ANDROID_PUBLISHER_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';

interface GoogleLineItem {
  productId?: string;
  expiryTime?: string;
  autoRenewingPlan?: {
    autoRenewEnabled?: boolean;
  };
  autoRenewing?: boolean;
}

interface GoogleSubscriptionPurchaseV2 {
  kind?: string;
  regionCode?: string;
  startTime?: string;
  subscriptionState?: string;
  latestOrderId?: string;
  acknowledgementState?: string;
  canceledStateContext?: Record<string, unknown>;
  revocationContext?: Record<string, unknown>;
  expiryTime?: string;
  autoRenewing?: boolean;
  lineItems?: GoogleLineItem[];
}

export function mapGoogleSubscriptionState(
  subscriptionState: string | undefined,
  revocationContext?: Record<string, unknown>,
): SubscriptionStatus {
  if (revocationContext && typeof revocationContext === 'object') {
    return 'refunded';
  }

  switch (subscriptionState) {
    case 'SUBSCRIPTION_STATE_ACTIVE':
      return 'active';
    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD':
      return 'grace';
    case 'SUBSCRIPTION_STATE_CANCELED':
      return 'cancelled';
    case 'SUBSCRIPTION_STATE_REFUNDED':
    case 'SUBSCRIPTION_STATE_REVOKED':
      return 'refunded';
    case 'SUBSCRIPTION_STATE_EXPIRED':
    case 'SUBSCRIPTION_STATE_ON_HOLD':
    case 'SUBSCRIPTION_STATE_PAUSED':
    case 'SUBSCRIPTION_STATE_PENDING':
    case 'SUBSCRIPTION_STATE_UNSPECIFIED':
      return 'expired';
    default:
      throw AppException.receiptInvalid(
        `Unsupported Google subscriptionState: ${String(subscriptionState ?? 'missing')}.`,
      );
  }
}

@Injectable()
export class GooglePlayVerifier implements StoreVerifier {
  private readonly logger = new Logger(GooglePlayVerifier.name);

  constructor(
    private readonly config: AppConfig,
    @Inject(GOOGLE_HTTP_CLIENT) private readonly httpClient: GoogleHttpClient,
    @Inject(GOOGLE_ACCESS_TOKEN_PROVIDER)
    private readonly tokenProvider: GoogleAccessTokenProvider,
  ) {}

  async verify(input: VerifyReceiptInput): Promise<VerifiedSubscription> {
    const productId = input.product_id?.trim() ?? '';
    const purchaseToken = input.purchase_token?.trim() ?? '';
    if (!productId || !purchaseToken) {
      throw AppException.receiptInvalid('product_id and purchase_token are required.');
    }

    const packageName = this.config.googlePlayPackage;
    if (!packageName) {
      throw new AppException(
        ErrorCode.INTERNAL,
        'GOOGLE_PLAY_PACKAGE is not configured.',
        null,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    const accessToken = await this.tokenProvider.getAccessToken();
    const url =
      `${ANDROID_PUBLISHER_BASE}/applications/${encodeURIComponent(packageName)}` +
      `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;

    const response = await this.executeWithSingle5xxRetry(url, accessToken, productId);

    let data: GoogleSubscriptionPurchaseV2;
    try {
      data = JSON.parse(response.body) as GoogleSubscriptionPurchaseV2;
    } catch {
      throw AppException.receiptInvalid('Invalid JSON response from Google Play.');
    }

    if (!data || typeof data !== 'object') {
      throw AppException.receiptInvalid('Empty response from Google Play.');
    }

    const status = mapGoogleSubscriptionState(data.subscriptionState, data.revocationContext);
    const lineItems = Array.isArray(data.lineItems) ? data.lineItems : [];
    const matchedItem = lineItems.find((li) => li.productId === productId) ?? lineItems[0];

    const rawExpiry = matchedItem?.expiryTime ?? data.expiryTime;
    const currentPeriodEnd = rawExpiry ? new Date(rawExpiry) : new Date(Number.NaN);
    if (Number.isNaN(currentPeriodEnd.getTime())) {
      throw AppException.receiptInvalid('Google Play response missing valid expiryTime.');
    }

    const autoRenew = Boolean(
      matchedItem?.autoRenewingPlan?.autoRenewEnabled ??
      matchedItem?.autoRenewing ??
      data.autoRenewing ??
      false,
    );

    const resolvedProductId =
      typeof matchedItem?.productId === 'string' && matchedItem.productId.trim().length > 0
        ? matchedItem.productId.trim()
        : productId;

    const rawOrderId = typeof data.latestOrderId === 'string' ? data.latestOrderId.trim() : '';
    const originalTxnId =
      rawOrderId.length > 0
        ? rawOrderId.split('..')[0]
        : `gp_txn_${createHash('sha256').update(purchaseToken, 'utf8').digest('hex').slice(0, 24)}`;

    const sanitizedRaw: Record<string, unknown> = {
      kind: data.kind ?? 'androidpublisher#subscriptionPurchaseV2',
      regionCode: data.regionCode ?? null,
      startTime: data.startTime ?? null,
      subscriptionState: data.subscriptionState ?? null,
      latestOrderId: data.latestOrderId ?? null,
      acknowledgementState: data.acknowledgementState ?? null,
      canceledStateContext: data.canceledStateContext ?? null,
      revocationContext: data.revocationContext ?? null,
      lineItems: lineItems.map((li) => ({
        productId: li.productId ?? null,
        expiryTime: li.expiryTime ?? null,
        autoRenewingPlan: li.autoRenewingPlan ?? null,
      })),
    };

    return {
      store: 'google',
      product_id: resolvedProductId,
      original_txn_id: originalTxnId,
      status,
      current_period_end: currentPeriodEnd,
      auto_renew: autoRenew,
      raw: sanitizedRaw,
    };
  }

  private async executeWithSingle5xxRetry(
    url: string,
    accessToken: string,
    productId: string,
  ): Promise<GoogleHttpResponse> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      let response: GoogleHttpResponse;
      try {
        response = await this.httpClient.request({
          method: 'GET',
          url,
          headers: { Authorization: `Bearer ${accessToken}` },
          timeoutMs: GOOGLE_PLAY_TIMEOUT_MS,
        });
      } catch (err) {
        if (err instanceof GoogleHttpTimeoutError) {
          this.logger.warn({ product_id: productId }, 'Google Play API request timed out');
          throw new AppException(
            ErrorCode.INTERNAL,
            'Google Play verification timed out.',
            null,
            HttpStatus.GATEWAY_TIMEOUT,
          );
        }
        this.logger.warn({ product_id: productId }, 'Google Play API network failure');
        throw new AppException(
          ErrorCode.INTERNAL,
          'Google Play verification network error.',
          null,
          HttpStatus.BAD_GATEWAY,
        );
      }

      if (response.status >= 200 && response.status < 300) {
        return response;
      }

      if (response.status >= 400 && response.status < 500) {
        this.logger.warn(
          { status: response.status, product_id: productId },
          'Google Play API returned 4xx; not retrying',
        );
        if (
          response.status === 400 ||
          response.status === 404 ||
          response.status === 410 ||
          response.status === 422
        ) {
          throw AppException.receiptInvalid('Google Play rejected the purchase token.');
        }
        throw new AppException(
          ErrorCode.INTERNAL,
          `Google Play API rejected request (${response.status}).`,
          null,
          HttpStatus.BAD_GATEWAY,
        );
      }

      if (response.status >= 500 && response.status < 600) {
        this.logger.warn(
          { status: response.status, attempt, product_id: productId },
          'Google Play API returned 5xx',
        );
        if (attempt === 1) {
          continue;
        }
        throw new AppException(
          ErrorCode.INTERNAL,
          `Google Play API unavailable (${response.status}).`,
          null,
          HttpStatus.BAD_GATEWAY,
        );
      }

      throw new AppException(
        ErrorCode.INTERNAL,
        `Unexpected Google Play API status (${response.status}).`,
        null,
        HttpStatus.BAD_GATEWAY,
      );
    }

    throw new AppException(
      ErrorCode.INTERNAL,
      'Google Play verification failed.',
      null,
      HttpStatus.BAD_GATEWAY,
    );
  }
}
