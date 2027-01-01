import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp, createSwaggerDocument } from './app.setup';
import { createLogger } from './common/logger/logger.factory';
import { PinoLoggerService } from './common/logger/logger.service';

async function bootstrap(): Promise<void> {
  const nodeEnv = process.env['NODE_ENV'] ?? 'development';
  const logLevel = process.env['LOG_LEVEL'] ?? 'info';
  const pinoLogger = createLogger(logLevel, nodeEnv);

  const app = await NestFactory.create(AppModule, {
    bodyParser: false,
    logger: new PinoLoggerService(pinoLogger),
    bufferLogs: true,
  });

  configureApp(app);

  if (process.env['SWAGGER_ENABLED'] === 'true' || nodeEnv !== 'production') {
    const document = createSwaggerDocument(app);
    SwaggerModule.setup('v1/docs', app, document);
  }

  const port = Number(process.env['PORT'] ?? 3002);
  await app.listen(port, '0.0.0.0');
  pinoLogger.info(`Activity service listening on port ${port}`);
}

bootstrap().catch((err) => {
  console.error('Fatal startup error', err);
  process.exit(1);
});
