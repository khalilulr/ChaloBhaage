import * as http from 'http';
import * as zlib from 'zlib';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import {
  TrackClientService,
  TrackFetchPermanentError,
  TrackFetchRetryableError,
} from './track-client.service';

describe('TrackClientService', () => {
  let server: http.Server;
  let baseUrl: string;
  let mode: 'gzip' | 'plain' | '500' | '404' | 'slow' | 'oversized' | 'bad_json' = 'gzip';
  let observedToken: string | undefined;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      observedToken = req.headers['x-internal-token'] as string | undefined;

      if (mode === '500') {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      if (mode === '404') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (mode === 'slow') {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200);
            res.end('[]');
          }
        }, 400);
        return;
      }
      if (mode === 'bad_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not valid json');
        return;
      }

      const pts = [
        { lat: 12.9716, lng: 77.5946, t: 0, acc: 5 },
        { lat: 12.972, lng: 77.5946, t: 10, acc: 5 },
      ];
      if (mode === 'plain') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(pts));
        return;
      }
      if (mode === 'oversized') {
        const big = Array.from({ length: 200 }, (_, i) => ({
          lat: 12.9716 + i * 0.0001,
          lng: 77.5946,
          t: i * 5,
        }));
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify(big), 'utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(gz);
        return;
      }

      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(pts), 'utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(gz);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeClient(maxBytes = 1_048_576, timeoutMs = 200): TrackClientService {
    const configService = new ConfigService({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      RABBITMQ_URL: 'amqp://localhost:5672',
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'int-tok',
      ACTIVITY_SERVICE_URL: baseUrl,
      ACTIVITY_SERVICE_TOKEN: 'act-secret-token',
      TRACK_FETCH_TIMEOUT_MS: String(timeoutMs),
      MAX_TRACK_UNCOMPRESSED_BYTES: String(maxBytes),
    });
    return new TrackClientService(new AppConfig(configService));
  }

  it('fetches and gunzips track JSON with X-Internal-Token', async () => {
    mode = 'gzip';
    const pts = await makeClient().fetchTrack('a_1');
    expect(observedToken).toBe('act-secret-token');
    expect(pts).toHaveLength(2);
    expect(pts[0]).toEqual({ lat: 12.9716, lng: 77.5946, t: 0, acc: 5 });
  });

  it('supports uncompressed JSON response', async () => {
    mode = 'plain';
    const pts = await makeClient().fetchTrack('a_2');
    expect(pts).toHaveLength(2);
  });

  it('throws TrackFetchRetryableError on HTTP 500 and timeout', async () => {
    mode = '500';
    await expect(makeClient().fetchTrack('a_3')).rejects.toThrow(TrackFetchRetryableError);
    mode = 'slow';
    await expect(makeClient(1_048_576, 100).fetchTrack('a_4')).rejects.toThrow(
      TrackFetchRetryableError,
    );
  });

  it('throws TrackFetchPermanentError on 404, bad JSON, and uncompressed size cap overflow', async () => {
    mode = '404';
    await expect(makeClient().fetchTrack('a_5')).rejects.toThrow(TrackFetchPermanentError);
    mode = 'bad_json';
    await expect(makeClient().fetchTrack('a_6')).rejects.toThrow(TrackFetchPermanentError);
    mode = 'oversized';
    await expect(makeClient(1024).fetchTrack('a_7')).rejects.toThrow(TrackFetchPermanentError);
  });
});
