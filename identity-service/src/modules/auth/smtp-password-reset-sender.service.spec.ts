import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { SmtpPasswordResetSender } from './smtp-password-reset-sender.service';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: jest.fn().mockResolvedValue({ messageId: 'msg_1' }),
  })),
}));

describe('SmtpPasswordResetSender', () => {
  it('sends email via SMTP transporter when EMAIL_MODE=smtp and SMTP_HOST is set', async () => {
    const config = new ConfigService({
      app: {
        nodeEnv: 'production',
        email: {
          mode: 'smtp',
          smtpHost: '127.0.0.1',
          smtpPort: 1025,
          smtpSecure: false,
          smtpUser: '',
          smtpPass: '',
          from: 'ChaloBhaage <noreply@chalobhaage.local>',
        },
      },
    });

    const sender = new SmtpPasswordResetSender(config);
    const expiresAt = new Date('2026-12-31T12:00:00.000Z');
    await sender.sendResetEmail({
      email: 'runner@example.com',
      userId: 'u_1',
      resetUrl: 'https://localhost/reset-password?token=abc123',
      expiresAt,
    });

    expect(nodemailer.createTransport).toHaveBeenCalledWith({
      host: '127.0.0.1',
      port: 1025,
      secure: false,
    });
    const transportInstance = (nodemailer.createTransport as jest.Mock).mock.results[0].value;
    expect(transportInstance.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'ChaloBhaage <noreply@chalobhaage.local>',
        to: 'runner@example.com',
        subject: 'Reset your ChaloBhaage password',
      }),
    );
  });

  it('throws when EMAIL_MODE=smtp without SMTP_HOST', () => {
    const config = new ConfigService({
      app: {
        nodeEnv: 'production',
        email: { mode: 'smtp', smtpHost: '', smtpPort: 587 },
      },
    });
    expect(() => new SmtpPasswordResetSender(config)).toThrow(/SMTP_HOST/);
  });
});
