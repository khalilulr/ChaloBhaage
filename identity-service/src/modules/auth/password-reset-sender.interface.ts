export const PASSWORD_RESET_SENDER = 'PASSWORD_RESET_SENDER';

export interface PasswordResetEmailPayload {
  email: string;
  userId: string;
  resetUrl: string;
  expiresAt: Date;
}

export interface PasswordResetSender {
  sendResetEmail(payload: PasswordResetEmailPayload): Promise<void>;
}
