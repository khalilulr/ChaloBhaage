import { HttpStatus, Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import { ProcessedEventsService } from '../events/processed-events.service';
import { SubscriptionPersistenceService } from '../subscriptions/subscription-persistence.service';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';

export interface GoogleWebhookResult {
  received: boolean;
  duplicate: boolean;
  applied: boolean;
  ignored?: boolean;
  reason?: string;
  user_id?: string;
  premium?: boolean;
}

interface ParsedGoogleNotification {
  notificationId: string;
  ignored: boolean;
  ignoreReason?: string;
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
    const parsed = this.parseGooglePubSubEnvelope(rawBody);
    const eventKey = `webhook:google:${parsed.notificationId}`;

    if (await this.processedEvents.exists(eventKey)) {
      return { received: true, duplicate: true, applied: false };
    }

    if (parsed.ignored) {
      const outcome = await this.processedEvents.runOnce<GoogleWebhookResult>(
        eventKey,
        async () => ({
          received: true,
          duplicate: false,
          applied: false,
          ignored: true,
          reason: parsed.ignoreReason ?? 'ignored_notification',
        }),
      );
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
            ignored: true,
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

  private parseGooglePubSubEnvelope(body: Record<string, unknown>): ParsedGoogleNotification {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw AppException.validationFailed(
        'Malformed Pub/Sub webhook body.',
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

    const message = body.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw AppException.validationFailed(
        'Pub/Sub envelope requires a message object.',
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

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
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

    let decoded: unknown;
    try {
      const jsonText = Buffer.from(rawData, 'base64').toString('utf8');
      decoded = JSON.parse(jsonText);
    } catch {
      throw AppException.validationFailed(
        'Invalid base64 JSON in Pub/Sub message.data.',
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw AppException.validationFailed(
        'Decoded Pub/Sub message.data must be a JSON object.',
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

    const payload = decoded as Record<string, unknown>;
    if (payload.testNotification !== undefined) {
      return {
        notificationId: messageId,
        ignored: true,
        ignoreReason: 'test_notification',
      };
    }

    if (payload.subscriptionNotification === undefined) {
      return {
        notificationId: messageId,
        ignored: true,
        ignoreReason: 'no_subscription_notification',
      };
    }

    const subNotif = payload.subscriptionNotification;
    if (!subNotif || typeof subNotif !== 'object' || Array.isArray(subNotif)) {
      throw AppException.validationFailed(
        'Invalid subscriptionNotification payload.',
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

    const notifObj = subNotif as Record<string, unknown>;
    const productId =
      typeof notifObj.subscriptionId === 'string' ? notifObj.subscriptionId.trim() : '';
    const purchaseToken =
      typeof notifObj.purchaseToken === 'string' ? notifObj.purchaseToken.trim() : '';

    if (!productId || !purchaseToken) {
      throw AppException.validationFailed(
        'subscriptionNotification.subscriptionId and purchaseToken are required.',
        [],
        HttpStatus.BAD_REQUEST,
      );
    }

    return {
      notificationId: messageId,
      ignored: false,
      productId,
      purchaseToken,
    };
  }
}
