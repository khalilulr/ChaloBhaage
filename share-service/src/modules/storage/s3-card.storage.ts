import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'stream';
import { AppConfig } from '../../common/config/app.config';
import {
  CardStorage,
  StorageObjectNotFoundError,
  StorageUnavailableError,
} from './card-storage.interface';

const DEFAULT_MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 50;

@Injectable()
export class S3CardStorage implements CardStorage, OnModuleDestroy {
  private readonly logger = new Logger(S3CardStorage.name);
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly timeoutMs: number;
  private readonly hasCustomEndpoint: boolean;

  constructor(private readonly config: AppConfig) {
    const endpoint = this.config.s3Endpoint;
    this.hasCustomEndpoint = Boolean(endpoint);
    this.bucket = this.config.s3Bucket;
    this.timeoutMs = this.config.s3TimeoutMs;
    this.client = new S3Client({
      region: this.config.s3Region,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      credentials: {
        accessKeyId: this.config.s3AccessKey,
        secretAccessKey: this.config.s3SecretKey,
      },
      maxAttempts: 1,
    });
  }

  static withClient(config: AppConfig, client: S3Client): S3CardStorage {
    const instance = new S3CardStorage(config);
    (instance as unknown as { client: S3Client }).client = client;
    return instance;
  }

  onModuleDestroy(): void {
    this.client.destroy();
  }

  async put(key: string, pngBuffer: Buffer): Promise<void> {
    await this.withRetry('put', async () => {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: pngBuffer,
          ContentType: 'image/png',
          ServerSideEncryption: this.hasCustomEndpoint ? undefined : 'AES256',
        }),
        { abortSignal: AbortSignal.timeout(this.timeoutMs) },
      );
    });
  }

  async getStream(key: string): Promise<Readable> {
    try {
      return await this.withRetry(
        'getStream',
        async () => {
          const res = await this.client.send(
            new GetObjectCommand({ Bucket: this.bucket, Key: key }),
            { abortSignal: AbortSignal.timeout(this.timeoutMs) },
          );
          if (!res.Body) {
            throw new StorageUnavailableError(`Empty response body for key ${key}`);
          }
          return res.Body as Readable;
        },
        /* rethrowNotFound */ true,
      );
    } catch (err) {
      if (isNotFoundError(err)) {
        throw new StorageObjectNotFoundError(key);
      }
      if (err instanceof StorageUnavailableError) {
        throw err;
      }
      throw new StorageUnavailableError(`Failed fetching card image ${key}`, err);
    }
  }

  async delete(key: string): Promise<void> {
    await this.withRetry('delete', async () => {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(this.timeoutMs),
      });
    });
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
      'S3 card storage operation failed after retries',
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
