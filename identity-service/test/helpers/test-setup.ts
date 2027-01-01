import { execSync } from 'child_process';
import * as path from 'path';
import { ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { AppModule } from '../../src/app.module';
import { AppException } from '../../src/common/errors/app.exception';
import { ErrorCode } from '../../src/common/errors/error-codes';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter';
import {
  APPLE_VERIFIER,
  GOOGLE_VERIFIER,
  ProviderVerifier,
} from '../../src/domain/providers/provider-verifier.interface';
import { RabbitMQService } from '../../src/outbox/rabbitmq.service';
import {
  PASSWORD_RESET_SENDER,
  PasswordResetEmailPayload,
  PasswordResetSender,
} from '../../src/modules/auth/password-reset-sender.interface';

export interface TestContext {
  app: NestExpressApplication;
  cleanup: () => Promise<void>;
}

export const mockGoogleVerifier: ProviderVerifier = {
  async verify(idToken: string) {
    if (idToken === 'valid.google.token') {
      return {
        providerSub: 'google-sub-user1',
        email: 'googleuser@example.com',
        emailVerified: true,
        displayName: 'Google Tester',
      };
    }
    throw new Error('Invalid Google token');
  },
};

export const mockAppleVerifier: ProviderVerifier = {
  async verify(idToken: string) {
    if (idToken === 'valid.apple.token') {
      return {
        providerSub: 'apple-sub-user2',
        email: 'appleuser@privaterelay.appleid.com',
        emailVerified: true,
        displayName: null,
      };
    }
    throw new Error('Invalid Apple token');
  },
};

export const mockRabbitMQService = {
  publish: jest.fn().mockResolvedValue(true),
  subscribe: jest.fn().mockResolvedValue(undefined),
  isConnected: jest.fn().mockReturnValue(true),
  close: jest.fn().mockResolvedValue(undefined),
};

export async function createTestApp(
  options: {
    managePostgres?: boolean;
    onResetEmail?: (payload: PasswordResetEmailPayload) => void;
  } = {},
): Promise<TestContext> {
  const managePostgres = options.managePostgres ?? process.env.USE_EXISTING_DATABASE !== 'true';
  let pgContainer: StartedPostgreSqlContainer | null = null;
  const prevDatabaseUrl = process.env.DATABASE_URL;

  if (managePostgres) {
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('identity_db')
      .withUsername('identity')
      .withPassword('identity_pass')
      .withStartupTimeout(120_000)
      .start();

    const dbUrl = pgContainer.getConnectionUri();
    process.env.DATABASE_URL = dbUrl;

    execSync('npx prisma migrate deploy', {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });
  }

  const resetSender: PasswordResetSender = {
    async sendResetEmail(payload) {
      options.onResetEmail?.(payload);
    },
  };

  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(GOOGLE_VERIFIER)
    .useValue(mockGoogleVerifier)
    .overrideProvider(APPLE_VERIFIER)
    .useValue(mockAppleVerifier)
    .overrideProvider(RabbitMQService)
    .useValue(mockRabbitMQService)
    .overrideProvider(PASSWORD_RESET_SENDER)
    .useValue(resetSender)
    .compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      exceptionFactory: (errors) =>
        new AppException(ErrorCode.VALIDATION_FAILED, 'Validation failed', {
          fields: errors.map((e) => ({
            field: e.property,
            constraints: e.constraints ?? {},
          })),
        }),
    }),
  );

  app.useGlobalFilters(new AllExceptionsFilter());

  app.setGlobalPrefix('v1', {
    exclude: ['health/live', 'health/ready', '.well-known/jwks.json'],
  });

  await app.init();

  return {
    app,
    cleanup: async () => {
      await app.close();
      if (pgContainer) {
        await pgContainer.stop();
        if (prevDatabaseUrl === undefined) {
          delete process.env.DATABASE_URL;
        } else {
          process.env.DATABASE_URL = prevDatabaseUrl;
        }
      }
    },
  };
}
