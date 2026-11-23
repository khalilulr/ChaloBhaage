import pino from 'pino';

/**
 * Creates a Pino logger instance.
 * Used both by NestJS (via useLogger) and standalone.
 * Passwords, tokens and raw emails are never logged – enforce at call sites.
 */
export function createLogger(level = process.env.LOG_LEVEL ?? 'info') {
  const isDev = process.env.NODE_ENV !== 'production';

  return pino(
    {
      level,
      redact: {
        paths: [
          'password',
          'passwordHash',
          'password_hash',
          'refresh_token',
          'refreshToken',
          'id_token',
          'idToken',
          'access_token',
          'accessToken',
          '*.password',
          '*.passwordHash',
        ],
        censor: '[REDACTED]',
      },
      serializers: {
        // Redact email from all log objects
        email: () => '[REDACTED_EMAIL]',
      },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level(label) {
          return { level: label };
        },
      },
    },
    isDev ? pino.destination(1) : pino.destination(1),
  );
}

export type AppLogger = ReturnType<typeof createLogger>;
