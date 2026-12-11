import { execSync } from 'child_process';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { AppConfig } from '../../src/common/config/app.config';
import { ConfigLifecycleService } from '../../src/modules/config/config-lifecycle.service';
import { PrismaOutboxRepository } from '../../src/modules/events/outbox.repository';
import { AnnounceSchedulerService } from '../../src/modules/jobs/announce-scheduler.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { TransactionHelper } from '../../src/prisma/transaction.helper';

export interface ConfigPersistenceTestEnv {
  pgContainer: StartedPostgreSqlContainer;
  databaseUrl: string;
  appConfig: AppConfig;
  prisma: PrismaService;
  txHelper: TransactionHelper;
  outboxRepo: PrismaOutboxRepository;
  lifecycleService: ConfigLifecycleService;
  announceScheduler: AnnounceSchedulerService;
  stop: () => Promise<void>;
}

export async function startPostgresTestEnv(): Promise<ConfigPersistenceTestEnv> {
  const pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('config_db')
    .withUsername('config')
    .withPassword('config_pass')
    .start();

  const databaseUrl = pgContainer.getConnectionUri();
  const serviceRoot = path.resolve(__dirname, '../..');

  execSync('npx prisma migrate deploy', {
    cwd: serviceRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });

  const configService = new ConfigService({
    DATABASE_URL: databaseUrl,
    RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'test-internal-token-1234',
    OUTBOX_POLL_INTERVAL_MS: '1000',
    OUTBOX_BATCH_SIZE: '50',
    ANNOUNCE_POLL_INTERVAL_MS: '5000',
  });

  const appConfig = new AppConfig(configService);
  const prisma = new PrismaService(appConfig);
  await prisma.$connect();

  const txHelper = new TransactionHelper(prisma);
  const outboxRepo = new PrismaOutboxRepository(prisma);
  const lifecycleService = new ConfigLifecycleService(prisma, txHelper, outboxRepo);
  const announceScheduler = new AnnounceSchedulerService(txHelper, outboxRepo, appConfig);

  const stop = async (): Promise<void> => {
    announceScheduler.onModuleDestroy();
    await prisma.$disconnect();
    await pgContainer.stop();
  };

  return {
    pgContainer,
    databaseUrl,
    appConfig,
    prisma,
    txHelper,
    outboxRepo,
    lifecycleService,
    announceScheduler,
    stop,
  };
}
