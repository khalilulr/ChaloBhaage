import pino from 'pino';

export const APP_LOGGER = Symbol('APP_LOGGER');
export type AppLogger = pino.Logger;

export const REDACT_PATHS = [
  'token',
  'purchase_token',
  'purchaseToken',
  'access_token',
  'service_account',
  'private_key',
  'client_email',
  'authorization',
  'note',
  'notes',
  'raw',
  'x-internal-token',
  'x-webhook-secret',
  '*.token',
  '*.purchase_token',
  '*.purchaseToken',
  '*.access_token',
  '*.service_account',
  '*.private_key',
  '*.client_email',
  '*.authorization',
  '*.note',
  '*.notes',
  'headers.authorization',
  'headers["x-internal-token"]',
  'headers["x-webhook-secret"]',
  'req.headers.authorization',
  'req.headers["x-internal-token"]',
  'req.headers["x-webhook-secret"]',
];

export function createPinoLogger(level = 'info'): pino.Logger {
  return pino({
    level,
    base: { service: 'subscription-service' },
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  });
}
