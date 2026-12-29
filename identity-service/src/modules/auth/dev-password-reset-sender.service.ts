import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PasswordResetEmailPayload, PasswordResetSender } from './password-reset-sender.interface';

@Injectable()
export class DevPasswordResetSender implements PasswordResetSender {
  private readonly logger = new Logger(DevPasswordResetSender.name);
  private readonly nodeEnv: string;

  constructor(private readonly config: ConfigService) {
    this.nodeEnv = this.config.get<string>('app.nodeEnv', 'development');
  }

  async sendResetEmail(payload: PasswordResetEmailPayload): Promise<void> {
    if (this.nodeEnv === 'production') {
      this.logger.log(
        `Password reset email dispatched for user ${payload.userId} (expires ${payload.expiresAt.toISOString()})`,
      );
      return;
    }

    this.logger.log(
      `[DEV EMAIL] Password reset for ${payload.email} (user ${payload.userId}, expires ${payload.expiresAt.toISOString()}): ${payload.resetUrl}`,
    );
  }
}
