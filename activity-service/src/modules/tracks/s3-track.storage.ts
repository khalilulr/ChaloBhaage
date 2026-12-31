import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'stream';
import { AppConfig } from '../../common/config/app.config';
import {
  StorageUnavailableError,
  StoredObjectSummary,
  TrackStorage,
} from './track-storage.interface';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 50;

@Injectable()
export class S3TrackStorage implements TrackStorage, OnModuleDestroy {
  private readonly logger = new Logger(S3TrackStorage.name);
  private readonly client: S3Client;
  private readonly publicClient: S3Client | null;
  private readonly bucket: string;

  constructor(private readonly config: AppConfig) {
    const endpoint = this.config.s3Endpoint;
    const publicEndpoint = this.config.s3PublicEndpoint;
    this.bucket = this.config.s3Bucket;
    this.client = new S3Client({
      region: this.config.s3Region,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      credentials: {
        accessKeyId: this.config.s3AccessKey,
        secretAccessKey: this.config.s3SecretKey,
      },
      // Disable SDK's built-in excessive retries so our bounded retry policy controls latency
      maxAttempts: 1,
    });
    this.publicClient =
      publicEndpoint && publicEndpoint !== endpoint
        ? new S3Client({
            region: this.config.s3Region,
            endpoint: publicEndpoint,
            forcePathStyle: true,
            credentials: {
              accessKeyId: this.config.s3AccessKey,
              secretAccessKey: this.config.s3SecretKey,
            },
            maxAttempts: 1,
          })
        : null;
  }

  onModuleDestroy(): void {
    this.client.destroy();
    this.publicClient?.destroy();
  }

  async put(key: string, gzipBuffer: Buffer): Promise<void> {
    await this.withRetry('put', async () => {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: gzipBuffer,
          ContentType: 'application/json',
          ContentEncoding: 'gzip',
          ServerSideEncryption: this.config.s3Endpoint ? undefined : 'AES256',
        }),
        { abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) },
      );
    });
  }

  async getStream(key: string): Promise<Readable> {
    return this.withRetry('getStream', async () => {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      if (!res.Body) {
        throw new StorageUnavailableError(`Empty response body for key ${key}`);
      }
      return res.Body as Readable;
    });
  }

  async delete(key: string): Promise<void> {
    await this.withRetry('delete', async () => {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.withRetry(
        'exists',
        async () => {
          await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
            abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          });
        },
        /* skipNotFound */ true,
      );
      return true;
    } catch (err) {
      if (isNotFoundError(err)) {
        return false;
      }
      if (err instanceof StorageUnavailableError) {
        throw err;
      }
      throw new StorageUnavailableError(`Failed checking existence for key ${key}`, err);
    }
  }

  async signedGetUrl(key: string, ttlSeconds: number): Promise<string> {
    try {
      const command = new GetObjectCommand({ Bucket: this.bucket, Key: key });
      const signer = this.publicClient ?? this.client;
      return await getSignedUrl(signer, command, { expiresIn: ttlSeconds });
    } catch (err) {
      throw new StorageUnavailableError(`Failed generating signed URL for key ${key}`, err);
    }
  }

  async listOlderThan(prefix: string, cutoff: Date, limit: number): Promise<StoredObjectSummary[]> {
    const collected: StoredObjectSummary[] = [];
    let continuationToken: string | undefined;

    do {
      const res = await this.withRetry('listOlderThan', async () =>
        this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
            MaxKeys: Math.min(1000, Math.max(1, limit)),
          }),
          { abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) },
        ),
      );

      for (const obj of res.Contents ?? []) {
        if (obj.Key && obj.LastModified && obj.LastModified.getTime() < cutoff.getTime()) {
          collected.push({
            key: obj.Key,
            lastModified: obj.LastModified,
            size: obj.Size ?? 0,
          });
          if (collected.length >= limit) {
            return collected;
          }
        }
      }

      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken && collected.length < limit);

    return collected;
  }

  private async withRetry<T>(
    op: string,
    fn: () => Promise<T>,
    rethrowNotFound = false,
  ): Promise<T> {
    let lastErr: unknown;

    for (let attempt = 0; attempt <= DEFAULT_MAX_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (rethrowNotFound && isNotFoundError(err)) {
          throw err;
        }
        lastErr = err;
        if (attempt < DEFAULT_MAX_RETRIES) {
          const delayMs = BASE_BACKOFF_MS * Math.pow(2, attempt);
          await sleep(delayMs);
        }
      }
    }

    this.logger.warn(
      { op, err: lastErr instanceof Error ? lastErr.message : String(lastErr) },
      'S3 storage operation failed after retries',
    );
    throw new StorageUnavailableError(`S3 ${op} failed`, lastErr);
  }
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
