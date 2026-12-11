import pino from 'pino';

export const APP_LOGGER = Symbol('APP_LOGGER');

export function createLogger(level: string, nodeEnv: string, destination?: pino.DestinationStream) {
  const options: pino.LoggerOptions = {
    level,
    redact: {
      paths: [
        'coordinates',
        '*.coordinates',
        'track',
        '*.track',
        'points',
        '*.points',
        'lat',
        'lng',
        '*.lat',
        '*.lng',
        'authorization',
        'req.headers.authorization',
        '*.authorization',
        'req.headers["x-internal-token"]',
        'token',
        'access_token',
        'refresh_token',
        'reason',
        '*.reason',
        'note',
        '*.note',
        'decision_note',
        '*.decision_note',
        'body',
        'req.body',
        '*.body',
        'payload',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req: (req) => ({
        method: req.method,
        url: req.url,
        trace_id: req.headers?.['x-trace-id'],
      }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
    ...(destination || nodeEnv === 'production' || nodeEnv === 'test'
      ? {}
      : { transport: { target: 'pino-pretty', options: { colorize: true } } }),
  };

  return destination ? pino(options, destination) : pino(options);
}

export type AppLogger = ReturnType<typeof createLogger>;
