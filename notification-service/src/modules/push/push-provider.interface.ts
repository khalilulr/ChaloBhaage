export const PUSH_PROVIDER = Symbol('PUSH_PROVIDER');

export type PushPlatform = 'android' | 'ios' | 'web';

export interface PushMessage {
  token: string;
  platform: PushPlatform;
  title: string;
  body: string;
  data?: Record<string, string>;
}

export type PushSendResult =
  | { status: 'sent'; messageId: string }
  | { status: 'invalid_token'; error: string }
  | { status: 'retryable_error'; error: string; retryAfterMs?: number }
  | { status: 'fatal_error'; error: string };

export interface PushProvider {
  send(message: PushMessage): Promise<PushSendResult>;
}
