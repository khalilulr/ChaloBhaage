import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor';
import { createLogger } from './common/logger/logger.factory';
import { PinoLoggerService } from './common/logger/logger.service';

async function bootstrap(): Promise<void> {
  const nodeEnv = process.env['NODE_ENV'] ?? 'development';
  const logLevel = process.env['LOG_LEVEL'] ?? 'info';
  const pinoLogger = createLogger(logLevel, nodeEnv);

  const app = await NestFactory.create(AppModule, {
    logger: new PinoLoggerService(pinoLogger),
    bufferLogs: true,
  });

  // ── Security ──────────────────────────────────────────────────────────────
  app.use(helmet());

  // ── Global prefix (health probes are excluded) ────────────────────────────
  app.setGlobalPrefix('v1', {
    exclude: ['health/live', 'health/ready', 'metrics'],
  });

  // ── Global pipes / filters / interceptors ─────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new EnvelopeInterceptor());

  // ── Swagger / OpenAPI ─────────────────────────────────────────────────────
  const swaggerConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Activity Service')
    .setDescription('Receives, validates, and serves activity sessions (runs, walks, treadmill).')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('v1/docs', app, document);

  // ── Start ─────────────────────────────────────────────────────────────────
  const port = Number(process.env['PORT'] ?? 3002);
  await app.listen(port, '0.0.0.0');
  pinoLogger.info(`Activity service listening on port ${port}`);
}

bootstrap().catch((err) => {
  console.error('Fatal startup error', err);
  process.exit(1);
});
