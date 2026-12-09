import pino from 'pino';

export interface AccessLogEntry {
  method: string;
  route: string;
  status: number;
  duration_ms: number;
  user_id: string | null;
  trace_id: string;
}

export type AccessLogSink = (entry: AccessLogEntry) => void;

export function createPinoAccessLogger(
  level = process.env.LOG_LEVEL ?? 'info',
): AccessLogSink {
  const logger = pino({
    level,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
  });

  return (entry: AccessLogEntry) => {
    logger.info({
      method: entry.method,
      route: entry.route,
      status: entry.status,
      duration_ms: entry.duration_ms,
      user_id: entry.user_id,
      trace_id: entry.trace_id,
    });
  };
}
