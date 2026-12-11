import pino from 'pino';

export const APP_LOGGER = Symbol('APP_LOGGER');

export function createLogger(
  level = process.env.LOG_LEVEL ?? 'info',
  nodeEnv = process.env.NODE_ENV ?? 'development',
  destination?: pino.DestinationStream,
) {
  const options: pino.LoggerOptions = {
    level,
    redact: {
      paths: [
        'password',
        '*.password',
        'password_hash',
        '*.password_hash',
        'authorization',
        'req.headers.authorization',
        '*.authorization',
        'x-internal-token',
        '*.x-internal-token',
        'token',
        '*.token',
        'access_token',
        '*.access_token',
        'refresh_token',
        '*.refresh_token',
        'track',
        '*.track',
        'points',
        '*.points',
        'route',
        '*.route',
        'coordinates',
        '*.coordinates',
        'lat',
        'lng',
        'latitude',
        'longitude',
        '*.lat',
        '*.lng',
        '*.latitude',
        '*.longitude',
        'body',
        'req.body',
        '*.body',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req: (req: { method?: string; url?: string; headers?: Record<string, unknown> }) => ({
        method: req.method,
        url: req.url,
        trace_id: req.headers?.['x-trace-id'],
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
    ...(destination || nodeEnv === 'production' || nodeEnv === 'test'
      ? {}
      : { transport: { target: 'pino-pretty', options: { colorize: true } } }),
  };

  return destination ? pino(options, destination) : pino(options);
}

export type AppLogger = ReturnType<typeof createLogger>;
