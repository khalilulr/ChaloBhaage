import { ServerResponse } from 'http';
import { Socket } from 'net';
import { ErrorCode } from './error-codes';

export interface ErrorEnvelope {
  data: null;
  error: {
    code: ErrorCode | string;
    message: string;
    details: Record<string, unknown>;
    trace_id: string;
  };
}

export function buildErrorEnvelope(
  code: ErrorCode | string,
  message: string,
  traceId: string,
  details: Record<string, unknown> = {},
): ErrorEnvelope {
  return {
    data: null,
    error: {
      code,
      message,
      details,
      trace_id: traceId,
    },
  };
}

export function sendHttpErrorEnvelope(
  res: ServerResponse,
  status: number,
  code: ErrorCode | string,
  message: string,
  traceId: string,
  details: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(
    buildErrorEnvelope(code, message, traceId, details),
  );
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Trace-Id', traceId);
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(payload);
}

export function sendWsErrorEnvelope(
  socket: Socket,
  status: number,
  statusText: string,
  code: ErrorCode | string,
  message: string,
  traceId: string,
  details: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const body = JSON.stringify(
    buildErrorEnvelope(code, message, traceId, details),
  );
  const lines = [
    `HTTP/1.1 ${status} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    `X-Trace-Id: ${traceId}`,
    'Connection: close',
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
    '',
    body,
  ];
  socket.end(lines.join('\r\n'));
}
