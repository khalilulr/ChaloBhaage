import pino from 'pino';

export function createLogger(level: string, nodeEnv: string) {
  return pino({
    level,
    ...(nodeEnv !== 'production'
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : {}),
    serializers: {
      // Never log full request bodies, track data or tokens
      req: (req) => ({
        method: req.method,
        url: req.url,
        trace_id: req.headers?.['x-trace-id'],
      }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  });
}

export type AppLogger = ReturnType<typeof createLogger>;
