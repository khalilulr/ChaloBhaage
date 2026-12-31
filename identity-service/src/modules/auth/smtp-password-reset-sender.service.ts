import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { PasswordResetEmailPayload, PasswordResetSender } from './password-reset-sender.interface';

@Injectable()
export class SmtpPasswordResetSender implements PasswordResetSender {
  private readonly logger = new Logger(SmtpPasswordResetSender.name);
  private readonly transporter: Transporter | null;
  private readonly emailMode: 'smtp' | 'log';
  private readonly fromAddress: string;

  constructor(private readonly config: ConfigService) {
    const nodeEnv = this.config.get<string>('app.nodeEnv', 'development');
    const configuredMode = this.config.get<string>('app.email.mode', '');
    const smtpHost = this.config.get<string>('app.email.smtpHost', '').trim();
    const smtpPort = this.config.get<number>('app.email.smtpPort', 587);
    const smtpSecure = this.config.get<boolean>('app.email.smtpSecure', false);
    const smtpUser = this.config.get<string>('app.email.smtpUser', '').trim();
    const smtpPass = this.config.get<string>('app.email.smtpPass', '');
    this.fromAddress = this.config
      .get<string>('app.email.from', 'ChaloBhaage <noreply@chalobhaage.local>')
      .trim();

    this.emailMode =
      configuredMode === 'smtp' ||
      (configuredMode !== 'log' && (nodeEnv === 'production' || smtpHost.length > 0))
        ? 'smtp'
        : 'log';

    if (this.emailMode === 'smtp') {
      if (!smtpHost) {
        throw new Error('SMTP_HOST is required when EMAIL_MODE=smtp');
      }
      this.transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        ...(smtpUser
          ? {
              auth: {
                user: smtpUser,
                pass: smtpPass,
              },
            }
          : {}),
      });
    } else {
      this.transporter = null;
    }
  }

  async sendResetEmail(payload: PasswordResetEmailPayload): Promise<void> {
    if (!this.transporter) {
      this.logger.log(
        `[DEV EMAIL] Password reset for ${payload.email} (user ${payload.userId}, expires ${payload.expiresAt.toISOString()}): ${payload.resetUrl}`,
      );
      return;
    }

    const expiresStr = payload.expiresAt.toUTCString();
    await this.transporter.sendMail({
      from: this.fromAddress,
      to: payload.email,
      subject: 'Reset your ChaloBhaage password',
      text: [
        'We received a request to reset your ChaloBhaage password.',
        '',
        `Reset link (expires ${expiresStr}):`,
        payload.resetUrl,
        '',
        'If you did not request this, you can safely ignore this email.',
      ].join('\n'),
      html: [
        '<p>We received a request to reset your <strong>ChaloBhaage</strong> password.</p>',
        `<p><a href="${escapeAttr(payload.resetUrl)}">Reset your password</a></p>`,
        `<p>This link expires at ${escapeAttr(expiresStr)}.</p>`,
        '<p>If you did not request this, you can safely ignore this email.</p>',
      ].join(''),
    });

    this.logger.log(
      `Dispatched SMTP password reset email for user ${payload.userId} (expires ${payload.expiresAt.toISOString()})`,
    );
  }
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
