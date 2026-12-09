import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import { ProcessedEventsService } from '../events/processed-events.service';
import { SubscriptionPersistenceService } from '../subscriptions/subscription-persistence.service';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';

export interface GoogleWebhookResult {
  received: boolean;
  duplicate: boolean;
  applied: boolean;
  reason?: string;
  user_id?: string;
  premium?: boolean;
}

interface ParsedGoogleNotification {
  notificationId: string;
  isTest: boolean;
  productId?: string;
  purchaseToken?: string;
}

@Injectable()
export class WebhooksService {
  constructor(
    private readonly processedEvents: ProcessedEventsService,
    private readonly verifierResolver: StoreVerifierResolver,
    private readonly persistence: SubscriptionPersistenceService,
  ) {}

  async handleGoogleWebhook(
    rawBody: Record<string, unknown>,
    traceId?: string,
  ): Promise<GoogleWebhookResult> {
    const parsed = this.parseGoogleNotification(rawBody);
    const eventKey = `webhook:google:${parsed.notificationId}`;

    if (await this.processedEvents.exists(eventKey)) {
      return { received: true, duplicate: true, applied: false };
    }

    if (parsed.isTest) {
      const outcome = await this.processedEvents.runOnce(eventKey, async () => ({
        received: true,
        duplicate: false,
        applied: false,
        reason: 'test_notification',
      }));
      if (!outcome.executed || !outcome.result) {
        return { received: true, duplicate: true, applied: false };
      }
      return outcome.result;
    }

    const verifier = this.verifierResolver.resolve('google');
    const verified = await verifier.verify({
      store: 'google',
      product_id: parsed.productId!,
      purchase_token: parsed.purchaseToken!,
    });

    const outcome = await this.processedEvents.runOnce<GoogleWebhookResult>(
      eventKey,
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sub_txn:${verified.original_txn_id}`}))`;
        const existing = await tx.subscription.findUnique({
          where: { original_txn_id: verified.original_txn_id },
        });
        if (!existing) {
          return {
            received: true,
            duplicate: false,
            applied: false,
            reason: 'subscription_not_found',
          };
        }

        const updated = await this.persistence.upsertSubscriptionAndRecomputeInTx(tx, {
          userId: existing.user_id,
          store: 'google',
          productId: verified.product_id,
          originalTxnId: verified.original_txn_id,
          status: verified.status,
          currentPeriodEnd: verified.current_period_end,
          autoRenew: verified.auto_renew,
          rawReceipt: {
            webhook_notification_id: parsed.notificationId,
            store_verification: verified.raw,
          },
          traceId,
        });

        return {
          received: true,
          duplicate: false,
          applied: true,
          user_id: existing.user_id,
          premium: updated.recompute.premium,
        };
      },
    );

    if (!outcome.executed || !outcome.result) {
      return { received: true, duplicate: true, applied: false };
    }
    return outcome.result;
  }

  private parseGoogleNotification(body: Record<string, unknown>): ParsedGoogleNotification {
    if (!body || typeof body !== 'object') {
      throw AppException.validationFailed('Invalid Google webhook payload.');
    }

    // Pub/Sub push format: { message: { messageId, data } }
    const message = body.message as Record<string, unknown> | undefined;
    if (message && typeof message === 'object') {
      const messageId =
        typeof message.messageId === 'string'
          ? message.messageId.trim()
          : typeof message.message_id === 'string'
            ? message.message_id.trim()
            : '';
      const rawData = typeof message.data === 'string' ? message.data.trim() : '';

      if (!messageId || !rawData) {
        throw AppException.validationFailed(
          'Pub/Sub message.messageId and message.data are required.',
        );
      }

      let decoded: Record<string, unknown>;
      try {
        decoded = JSON.parse(Buffer.from(rawData, 'base64').toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        throw AppException.validationFailed('Invalid base64 JSON in Pub/Sub message.data.');
      }

      if (decoded.testNotification) {
        return { notificationId: messageId, isTest: true };
      }

      const subNotif = decoded.subscriptionNotification as Record<string, unknown> | undefined;
      const productId =
        typeof subNotif?.subscriptionId === 'string' ? subNotif.subscriptionId.trim() : '';
      const purchaseToken =
        typeof subNotif?.purchaseToken === 'string' ? subNotif.purchaseToken.trim() : '';

      if (!productId || !purchaseToken) {
        throw AppException.validationFailed(
          'subscriptionNotification.subscriptionId and purchaseToken are required.',
        );
      }

      return {
        notificationId: messageId,
        isTest: false,
        productId,
        purchaseToken,
      };
    }

    // Flat notification format: { notification_id, product_id, purchase_token }
    const notificationId =
      typeof body.notification_id === 'string'
        ? body.notification_id.trim()
        : typeof body.message_id === 'string'
          ? body.message_id.trim()
          : '';
    if (!notificationId) {
      throw AppException.validationFailed('Missing notification_id.');
    }

    const productId =
      typeof body.product_id === 'string'
        ? body.product_id.trim()
        : typeof body.subscriptionId === 'string'
          ? body.subscriptionId.trim()
          : '';
    const purchaseToken =
      typeof body.purchase_token === 'string'
        ? body.purchase_token.trim()
        : typeof body.purchaseToken === 'string'
          ? body.purchaseToken.trim()
          : '';

    if (!productId || !purchaseToken) {
      throw AppException.validationFailed('product_id and purchase_token are required.');
    }

    return {
      notificationId,
      isTest: false,
      productId,
      purchaseToken,
    };
  }
}
