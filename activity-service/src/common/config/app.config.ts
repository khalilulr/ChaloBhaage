import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return this.num('PORT', 3002);
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }

  get logLevel(): string {
    return this.config.get<string>('LOG_LEVEL', 'info');
  }

  get databaseUrl(): string {
    return this.required('DATABASE_URL');
  }

  get dbPoolMax(): number {
    return this.num('DB_POOL_MAX', 20);
  }

  get rabbitmqUrl(): string {
    return this.required('RABBITMQ_URL');
  }

  get s3Endpoint(): string | undefined {
    return this.config.get<string>('S3_ENDPOINT');
  }

  get s3Region(): string {
    return this.config.get<string>('S3_REGION', 'us-east-1');
  }

  get s3Bucket(): string {
    return this.required('S3_BUCKET');
  }

  get s3AccessKey(): string {
    return this.required('S3_ACCESS_KEY');
  }

  get s3SecretKey(): string {
    return this.required('S3_SECRET_KEY');
  }

  get identityJwksUrl(): string {
    return this.required('IDENTITY_JWKS_URL');
  }

  get jwksCooldownMs(): number {
    return this.num('JWKS_COOLDOWN_MS', 30_000);
  }

  get internalApiToken(): string {
    return this.required('INTERNAL_API_TOKEN');
  }

  get maxBodyBytes(): number {
    return this.num('MAX_BODY_BYTES', 5_242_880);
  }

  get maxTrackPoints(): number {
    return this.num('MAX_TRACK_POINTS', 20_000);
  }

  get maxUncompressedBytes(): number {
    return this.num('MAX_UNCOMPRESSED_BYTES', 20_971_520);
  }

  get maxActivityAgeDays(): number {
    return this.num('MAX_ACTIVITY_AGE_DAYS', 14);
  }

  get futureSkewS(): number {
    return this.num('FUTURE_SKEW_S', 300);
  }

  get maxDistanceM(): number {
    return this.num('MAX_DISTANCE_M', 250_000);
  }

  get maxDurationS(): number {
    return this.num('MAX_DURATION_S', 86_400);
  }

  get trackRetentionDays(): number {
    return this.num('TRACK_RETENTION_DAYS', 90);
  }

  get signedUrlTtlS(): number {
    return this.num('SIGNED_URL_TTL_S', 300);
  }

  get estimatedCoinsPerKm(): number {
    return this.num('ESTIMATED_COINS_PER_KM', 8);
  }

  get estimatedTreadmillFactor(): number {
    return this.num('ESTIMATED_TREADMILL_FACTOR', 0.5);
  }

  get maxPendingPerOwner(): number {
    return this.num('MAX_PENDING_PER_OWNER', 20);
  }

  get consumerPrefetch(): number {
    return this.num('CONSUMER_PREFETCH', 10);
  }

  get outboxPollIntervalMs(): number {
    return this.num('OUTBOX_POLL_INTERVAL_MS', 1000);
  }

  get outboxBatchSize(): number {
    return this.num('OUTBOX_BATCH_SIZE', 50);
  }

  get mergeBatchSize(): number {
    return this.num('MERGE_BATCH_SIZE', 100);
  }

  get retryDelaysMs(): number[] {
    const raw = this.config.get<string>('RETRY_DELAYS_MS');
    if (!raw || raw.trim().length === 0) {
      return [1_000, 5_000, 15_000, 60_000];
    }
    const parsed = raw
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    return parsed.length === 4 ? parsed : [1_000, 5_000, 15_000, 60_000];
  }

  private num(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  private required(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) throw new Error(`Missing required env var: ${key}`);
    return value;
  }
}
