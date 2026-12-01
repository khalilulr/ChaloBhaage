import { createHash } from 'crypto';
import { Readable } from 'stream';
import { createGunzip, gzip } from 'zlib';
import { promisify } from 'util';
import { TrackPoint } from '../../domain/types';

const gzipAsync = promisify(gzip);

export class TrackCodecError extends Error {
  constructor(
    public readonly code: 'TRACK_TOO_LARGE' | 'INVALID_GZIP' | 'INVALID_JSON',
    message: string,
  ) {
    super(message);
    this.name = 'TrackCodecError';
  }
}

export interface EncodedTrack {
  buffer: Buffer;
  sha256: string;
  bytes: number;
}

/**
 * Serializes track points to JSON and gzips them.
 * Returns the gzipped buffer, SHA-256 hex digest of the buffer, and byte length.
 */
export async function encodeTrack(points: readonly TrackPoint[]): Promise<EncodedTrack> {
  const json = JSON.stringify(points);
  const buffer = await gzipAsync(Buffer.from(json, 'utf-8'));
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  return { buffer, sha256, bytes: buffer.length };
}

/**
 * Safely gunzips a buffer while enforcing a strict `maxUncompressedBytes` limit
 * during streaming decompression to stop gzip bombs before memory exhaustion.
 */
export async function decodeTrack(
  gzipBuffer: Buffer,
  maxUncompressedBytes: number,
): Promise<TrackPoint[]> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const gunzip = createGunzip();
    const source = Readable.from(gzipBuffer);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      reject(err);
    };

    gunzip.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxUncompressedBytes) {
        fail(
          new TrackCodecError(
            'TRACK_TOO_LARGE',
            `Decompressed track exceeds limit of ${maxUncompressedBytes} bytes`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on('error', (err) => {
      fail(new TrackCodecError('INVALID_GZIP', `Invalid gzip stream: ${err.message}`));
    });

    gunzip.on('end', () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    source.on('error', (err) => {
      fail(new TrackCodecError('INVALID_GZIP', err.message));
    });

    source.pipe(gunzip);
  });

  const text = Buffer.concat(chunks).toString('utf-8');
  try {
    return JSON.parse(text) as TrackPoint[];
  } catch {
    throw new TrackCodecError('INVALID_JSON', 'Decompressed track payload is not valid JSON.');
  }
}
