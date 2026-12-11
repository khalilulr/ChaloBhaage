import * as http from 'http';
import * as https from 'https';
import * as zlib from 'zlib';
import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { TrackPoint } from '../../domain/risk/types';

export class TrackFetchRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrackFetchRetryableError';
  }
}

export class TrackFetchPermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrackFetchPermanentError';
  }
}

@Injectable()
export class TrackClientService {
  constructor(private readonly config: AppConfig) {}

  async fetchTrack(activityId: string): Promise<TrackPoint[]> {
    const baseUrl = this.config.activityServiceUrl.replace(/\/+$/, '');
    const targetUrl = new URL(
      `${baseUrl}/internal/activities/${encodeURIComponent(activityId)}/track`,
    );
    const maxUncompressed = this.config.maxTrackUncompressedBytes;
    const maxWireBytes = maxUncompressed * 2;
    const timeoutMs = this.config.trackFetchTimeoutMs;

    const rawBytes = await this.fetchAndDecompress(
      targetUrl,
      maxUncompressed,
      maxWireBytes,
      timeoutMs,
    );
    return this.parseAndValidateTrack(rawBytes.toString('utf8'));
  }

  private fetchAndDecompress(
    url: URL,
    maxUncompressedBytes: number,
    maxWireBytes: number,
    timeoutMs: number,
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const client = url.protocol === 'https:' ? https : http;
      const req = client.request(
        url,
        {
          method: 'GET',
          headers: {
            'x-internal-token': this.config.activityServiceToken,
            'accept-encoding': 'gzip',
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status === 404 || status === 401 || status === 403 || status === 400) {
            res.resume();
            fail(new TrackFetchPermanentError(`Track fetch returned non-retryable HTTP ${status}`));
            return;
          }
          if (status !== 200) {
            res.resume();
            fail(new TrackFetchRetryableError(`Track fetch returned HTTP ${status}`));
            return;
          }

          const contentEncoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
          const wireChunks: Buffer[] = [];
          let wireTotal = 0;

          res.on('data', (chunk: Buffer) => {
            wireTotal += chunk.length;
            if (wireTotal > maxWireBytes) {
              req.destroy();
              res.destroy();
              fail(
                new TrackFetchPermanentError(
                  `Track wire payload exceeded cap (${wireTotal} > ${maxWireBytes})`,
                ),
              );
              return;
            }
            wireChunks.push(chunk);
          });

          res.on('error', (err) => {
            fail(new TrackFetchRetryableError(`Track stream error: ${err.message}`));
          });

          res.on('end', () => {
            if (settled) return;
            const rawBuffer = Buffer.concat(wireChunks);
            const isGzip =
              contentEncoding.includes('gzip') ||
              (rawBuffer.length >= 2 && rawBuffer[0] === 0x1f && rawBuffer[1] === 0x8b);

            if (!isGzip) {
              if (rawBuffer.length > maxUncompressedBytes) {
                fail(
                  new TrackFetchPermanentError(
                    `Track payload exceeded MAX_TRACK_UNCOMPRESSED_BYTES (${rawBuffer.length} > ${maxUncompressedBytes})`,
                  ),
                );
                return;
              }
              settled = true;
              resolve(rawBuffer);
              return;
            }

            this.gunzipWithLimit(rawBuffer, maxUncompressedBytes)
              .then((buf) => {
                if (!settled) {
                  settled = true;
                  resolve(buf);
                }
              })
              .catch(fail);
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy();
        fail(new TrackFetchRetryableError(`Track fetch timed out after ${timeoutMs} ms`));
      });

      req.on('error', (err) => {
        fail(new TrackFetchRetryableError(`Track fetch failed: ${err.message}`));
      });

      req.end();
    });
  }

  private gunzipWithLimit(compressed: Buffer, maxUncompressedBytes: number): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const gunzip = zlib.createGunzip();
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;

      gunzip.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxUncompressedBytes) {
          done = true;
          gunzip.destroy();
          reject(
            new TrackFetchPermanentError(
              `Uncompressed track exceeded MAX_TRACK_UNCOMPRESSED_BYTES (${total} > ${maxUncompressedBytes})`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });

      gunzip.on('error', (err) => {
        if (!done) {
          done = true;
          reject(new TrackFetchRetryableError(`Track gunzip failed: ${err.message}`));
        }
      });

      gunzip.on('end', () => {
        if (!done) {
          done = true;
          resolve(Buffer.concat(chunks));
        }
      });

      gunzip.end(compressed);
    });
  }

  private parseAndValidateTrack(jsonText: string): TrackPoint[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new TrackFetchPermanentError('Track JSON is malformed');
    }

    if (!Array.isArray(parsed)) {
      throw new TrackFetchPermanentError('Track payload must be a JSON array');
    }

    const points: TrackPoint[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) {
        throw new TrackFetchPermanentError('Track point must be an object');
      }
      const p = item as Record<string, unknown>;
      if (
        typeof p.lat !== 'number' ||
        !Number.isFinite(p.lat) ||
        typeof p.lng !== 'number' ||
        !Number.isFinite(p.lng) ||
        typeof p.t !== 'number' ||
        !Number.isFinite(p.t)
      ) {
        throw new TrackFetchPermanentError('Track point missing valid lat/lng/t');
      }
      points.push({
        lat: p.lat,
        lng: p.lng,
        t: p.t,
        ...(typeof p.acc === 'number' && Number.isFinite(p.acc) ? { acc: p.acc } : {}),
        ...(typeof p.alt === 'number' && Number.isFinite(p.alt) ? { alt: p.alt } : {}),
      });
    }
    return points;
  }
}
