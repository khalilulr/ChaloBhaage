import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class AppConfig {
  constructor(private readonly config: ConfigService) {}

  get port(): number {
    return this.config.get<number>('PORT', 3002);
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
    return this.config.get<number>('DB_POOL_MAX', 20);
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

  get internalApiToken(): string {
    return this.required('INTERNAL_API_TOKEN');
  }

  get maxBodyBytes(): number {
    return this.config.get<number>('MAX_BODY_BYTES', 5_242_880);
  }

  get maxTrackPoints(): number {
    return this.config.get<number>('MAX_TRACK_POINTS', 100_000);
  }

  get maxUncompressedBytes(): number {
    return this.config.get<number>('MAX_UNCOMPRESSED_BYTES', 20_971_520);
  }

  get maxActivityAgeDays(): number {
    return this.config.get<number>('MAX_ACTIVITY_AGE_DAYS', 14);
  }

  get futureSkewS(): number {
    return this.config.get<number>('FUTURE_SKEW_S', 300);
  }

  get maxDistanceM(): number {
    return this.config.get<number>('MAX_DISTANCE_M', 250_000);
  }

  get maxDurationS(): number {
    return this.config.get<number>('MAX_DURATION_S', 86_400);
  }

  get trackRetentionDays(): number {
    return this.config.get<number>('TRACK_RETENTION_DAYS', 90);
  }

  get signedUrlTtlS(): number {
    return this.config.get<number>('SIGNED_URL_TTL_S', 300);
  }

  get estimatedCoinsPerKm(): number {
    return this.config.get<number>('ESTIMATED_COINS_PER_KM', 8);
  }

  private required(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) throw new Error(`Missing required env var: ${key}`);
    return value;
  }
}
