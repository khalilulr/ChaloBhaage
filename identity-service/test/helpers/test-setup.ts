import { ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../../src/app.module';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter';
import {
  APPLE_VERIFIER,
  GOOGLE_VERIFIER,
  ProviderVerifier,
} from '../../src/domain/providers/provider-verifier.interface';
import { RabbitMQService } from '../../src/outbox/rabbitmq.service';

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

export async function createTestApp(): Promise<TestContext> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(GOOGLE_VERIFIER)
    .useValue(mockGoogleVerifier)
    .overrideProvider(APPLE_VERIFIER)
    .useValue(mockAppleVerifier)
    .overrideProvider(RabbitMQService)
    .useValue(mockRabbitMQService)
    .compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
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
    },
  };
}
