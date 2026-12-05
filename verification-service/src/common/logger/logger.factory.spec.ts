import { Writable } from 'stream';
import { createLogger } from './logger.factory';

describe('Pino Logger Redaction', () => {
  it('redacts coordinates, track points, tokens, reasons, and notes', () => {
    const lines: string[] = [];
    const dest = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString('utf-8'));
        callback();
      },
    });

    const logger = createLogger('info', 'test', dest);
    logger.info(
      {
        activity_id: 'a_1',
        coordinates: [{ lat: 12.97, lng: 77.59 }],
        reason: 'sensitive appeal explanation',
        note: 'private reviewer note',
        token: 'super-secret-token',
      },
      'audit log',
    );

    const parsed = JSON.parse(lines[0]);
    expect(parsed.activity_id).toBe('a_1');
    expect(parsed.coordinates).toBe('[REDACTED]');
    expect(parsed.reason).toBe('[REDACTED]');
    expect(parsed.note).toBe('[REDACTED]');
    expect(parsed.token).toBe('[REDACTED]');
  });
});
