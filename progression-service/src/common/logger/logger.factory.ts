import pino from 'pino';

export const APP_LOGGER = Symbol('APP_LOGGER');
export type AppLogger = pino.Logger;

export const REDACT_PATHS = [
  'token',
  'authorization',
  'x-internal-token',
  '*.token',
  '*.authorization',
  'headers.authorization',
  'headers["x-internal-token"]',
  'req.headers.authorization',
  'req.headers["x-internal-token"]',
];

export function createPinoLogger(level = 'info'): pino.Logger {
  return pino({
    level,
    base: { service: 'progression-service' },
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  });
}
