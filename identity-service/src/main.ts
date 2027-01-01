import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { RequestMethod, ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';
import { AppLoggerService } from './common/logger/logger.service';
import { AppException } from './common/errors/app.exception';
import { ErrorCode } from './common/errors/error-codes';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

async function bootstrap() {
  const logger = new AppLoggerService();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  app.useLogger(logger);

  const configService = app.get(ConfigService);
  const port = configService.get<number>('app.port', 3001);

  // ── Security headers ──────────────────────────────────────────────────────
  app.use(helmet());

  // ── Request body size limits (1 MB) ───────────────────────────────────────
  app.use(json({ limit: '1mb' }));
  app.use(urlencoded({ extended: true, limit: '1mb' }));

  // ── Global pipes ──────────────────────────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown fields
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

  // ── Global exception filter ───────────────────────────────────────────────
  app.useGlobalFilters(new AllExceptionsFilter());

  // ── API versioning (prefix /v1) ───────────────────────────────────────────
  app.setGlobalPrefix('v1', {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
      { path: '.well-known/jwks.json', method: RequestMethod.GET },
      { path: 'internal/(.*)', method: RequestMethod.ALL },
      { path: 'reset-password', method: RequestMethod.GET },
      { path: 'reset-password', method: RequestMethod.POST },
      { path: 'delete-account', method: RequestMethod.GET },
      { path: 'delete-account', method: RequestMethod.POST },
    ],
  });

  // ── Swagger / OpenAPI ─────────────────────────────────────────────────────
  const swaggerEnabled =
    process.env['SWAGGER_ENABLED'] === 'true' ||
    (process.env['NODE_ENV'] ?? 'development') !== 'production';
  if (swaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('ChaloBhaage – Identity Service')
      .setDescription('Manages guests, user accounts, authentication tokens and events.')
      .setVersion('1.0')
      .addBearerAuth()
      .addServer(`http://localhost:${port}`)
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document);

    // Also write openapi.json at startup for contract tests
    const fs = await import('fs/promises');
    await fs.writeFile('openapi.json', JSON.stringify(document, null, 2));
  }

  // ── Start listening ───────────────────────────────────────────────────────
  await app.listen(port, '0.0.0.0');

  logger.log(`Identity service listening on port ${port}`, 'Bootstrap');
}

bootstrap().catch((err) => {
  console.error('Fatal error during bootstrap', err);
  process.exit(1);
});
