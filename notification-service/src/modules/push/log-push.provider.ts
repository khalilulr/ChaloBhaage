import { Injectable, Logger } from '@nestjs/common';
import { ulid } from 'ulid';
import { PushMessage, PushProvider, PushSendResult } from './push-provider.interface';

export function maskDeviceToken(token: string): string {
  if (token.length <= 8) {
    return '***';
  }
  return `***${token.slice(-4)}`;
}

@Injectable()
export class LogPushProvider implements PushProvider {
  private readonly logger = new Logger(LogPushProvider.name);

  async send(message: PushMessage): Promise<PushSendResult> {
    if (!message.token || message.token.trim().length === 0) {
      return { status: 'invalid_token', error: 'Empty device token.' };
    }

    const messageId = `log_${ulid()}`;
    this.logger.log({
      message_id: messageId,
      platform: message.platform,
      token_suffix: maskDeviceToken(message.token),
      title: message.title,
      body: message.body,
      data: message.data ?? {},
    });

    return { status: 'sent', messageId };
  }
}
