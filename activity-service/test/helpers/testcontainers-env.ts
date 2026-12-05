import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { AppConfig } from '../../src/common/config/app.config';
import { PrismaService } from '../../src/prisma/prisma.service';
import { TransactionHelper } from '../../src/prisma/transaction.helper';
import { PrismaActivityRepository } from '../../src/repositories/prisma-activity.repository';
import { PrismaOutboxRepository } from '../../src/repositories/prisma-outbox.repository';
import { PrismaOutcomeRepository } from '../../src/repositories/prisma-outcome.repository';
import { PrismaProcessedEventsRepository } from '../../src/repositories/prisma-processed-events.repository';
import { S3TrackStorage } from '../../src/modules/tracks/s3-track.storage';
import { ActivityPersistenceService } from '../../src/modules/activities/activity-persistence.service';

export interface PersistenceTestEnv {
  pgContainer: StartedTestContainer;
  minioContainer: StartedTestContainer;
  databaseUrl: string;
  s3Endpoint: string;
  bucket: string;
  s3Client: S3Client;
  appConfig: AppConfig;
  prisma: PrismaService;
  txHelper: TransactionHelper;
  activityRepo: PrismaActivityRepository;
  outcomeRepo: PrismaOutcomeRepository;
  outboxRepo: PrismaOutboxRepository;
  processedEventsRepo: PrismaProcessedEventsRepository;
  storage: S3TrackStorage;
  persistenceService: ActivityPersistenceService;
  listAllBucketKeys: () => Promise<string[]>;
  stop: () => Promise<void>;
}

function resolveMinioImage(): string {
  if (process.env['MINIO_IMAGE']) {
    return process.env['MINIO_IMAGE'];
  }
  const serviceRoot = path.resolve(__dirname, '../..');
  for (const envFile of ['.env', '.env.example']) {
    const filePath = path.join(serviceRoot, envFile);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf-8');
    const match = /^MINIO_IMAGE=(.+)$/m.exec(content);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  throw new Error('MINIO_IMAGE must be set in environment, .env, or .env.example');
}

export async function startPersistenceTestEnv(): Promise<PersistenceTestEnv> {
  const pgContainer = await new GenericContainer('postgres:16-alpine')
    .withEnvironment({
      POSTGRES_DB: 'activity_db',
      POSTGRES_USER: 'activity',
      POSTGRES_PASSWORD: 'activity_pass',
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();

  const minioImage = resolveMinioImage();
  const minioContainer = await new GenericContainer(minioImage)
    .withCommand(['server', '/tmp/data'])
    .withEnvironment({
      MINIO_ROOT_USER: 'minioadmin',
      MINIO_ROOT_PASSWORD: 'minioadmin',
    })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
    .start();

  const pgHost = pgContainer.getHost();
  const pgPort = pgContainer.getMappedPort(5432);
  const databaseUrl = `postgresql://activity:activity_pass@${pgHost}:${pgPort}/activity_db`;

  const s3Host = minioContainer.getHost();
  const s3Port = minioContainer.getMappedPort(9000);
  const s3Endpoint = `http://${s3Host}:${s3Port}`;
  const bucket = 'chalobhaage-tracks';

  // Run Prisma migrations cleanly against the fresh container
  const serviceRoot = path.resolve(__dirname, '../..');
  execSync('npx prisma migrate deploy', {
    cwd: serviceRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });

  // Create MinIO bucket
  const s3Client = new S3Client({
    region: 'us-east-1',
    endpoint: s3Endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
  await s3Client.send(new CreateBucketCommand({ Bucket: bucket }));

  process.env['DATABASE_URL'] = databaseUrl;
  const configService = new ConfigService({
    DATABASE_URL: databaseUrl,
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    S3_ENDPOINT: s3Endpoint,
    S3_REGION: 'us-east-1',
    S3_BUCKET: bucket,
    S3_ACCESS_KEY: 'minioadmin',
    S3_SECRET_KEY: 'minioadmin',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'test-internal-token',
    ESTIMATED_COINS_PER_KM: 8,
  });
  const appConfig = new AppConfig(configService);

  const prisma = new PrismaService();
  await prisma.$connect();

  const txHelper = new TransactionHelper(prisma);
  const activityRepo = new PrismaActivityRepository(prisma);
  const outcomeRepo = new PrismaOutcomeRepository(prisma);
  const outboxRepo = new PrismaOutboxRepository(prisma);
  const processedEventsRepo = new PrismaProcessedEventsRepository(prisma);
  const storage = new S3TrackStorage(appConfig);
  const persistenceService = new ActivityPersistenceService(
    activityRepo,
    storage,
    txHelper,
    appConfig,
  );

  const listAllBucketKeys = async (): Promise<string[]> => {
    const res = await s3Client.send(new ListObjectsV2Command({ Bucket: bucket }));
    return (res.Contents ?? []).map((o) => o.Key!).filter(Boolean);
  };

  const stop = async (): Promise<void> => {
    storage.onModuleDestroy();
    s3Client.destroy();
    await prisma.$disconnect();
    await Promise.all([pgContainer.stop(), minioContainer.stop()]);
  };

  return {
    pgContainer,
    minioContainer,
    databaseUrl,
    s3Endpoint,
    bucket,
    s3Client,
    appConfig,
    prisma,
    txHelper,
    activityRepo,
    outcomeRepo,
    outboxRepo,
    processedEventsRepo,
    storage,
    persistenceService,
    listAllBucketKeys,
    stop,
  };
}
