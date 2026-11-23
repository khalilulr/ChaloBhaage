import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import fastifyHelmet from '@fastify/helmet';
import { AppModule } from './app.module';
import { createLogger } from './common/logger/logger.factory';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

async function bootstrap() {
  const logger = createLogger();

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false, bodyLimit: 1_048_576 }), // 1 MB body limit
    { bufferLogs: true },
  );

  app.useLogger(logger);

  const configService = app.get(ConfigService);

  // ── Security headers ──────────────────────────────────────────────────────
  await app.register(fastifyHelmet);

  // ── Global pipes ──────────────────────────────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,       // strip unknown fields
      forbidNonWhitelisted: false,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // ── Global exception filter ───────────────────────────────────────────────
  app.useGlobalFilters(new AllExceptionsFilter());

  // ── API versioning (prefix /v1) ───────────────────────────────────────────
  app.setGlobalPrefix('v1', {
    exclude: ['health/live', 'health/ready', '.well-known/jwks.json'],
  });

  // ── Swagger / OpenAPI ─────────────────────────────────────────────────────
  const swaggerConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Identity Service')
    .setDescription(
      'Manages guests, user accounts, authentication tokens and events.',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addServer(`http://localhost:${configService.get('PORT', 3001)}`)
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  // Also write openapi.json at startup for contract tests
  const fs = await import('fs/promises');
  await fs.writeFile('openapi.json', JSON.stringify(document, null, 2));

  // ── Start listening ───────────────────────────────────────────────────────
  const port = configService.get<number>('PORT', 3001);
  await app.listen(port, '0.0.0.0');

  logger.log(`Identity service listening on port ${port}`, 'Bootstrap');
}

bootstrap().catch((err) => {
  console.error('Fatal error during bootstrap', err);
  process.exit(1);
});
