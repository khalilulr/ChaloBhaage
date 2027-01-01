import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { AppLoggerService } from './common/logger/logger.service';
import { AppConfig } from './config/app.config';
import { setupGatewaySwagger } from './swagger/swagger.setup';

async function bootstrap() {
  const logger = new AppLoggerService();

  // bodyParser MUST be disabled so request bodies are streamed untouched
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    bufferLogs: true,
  });

  app.useLogger(logger);

  const config = app.get(AppConfig);
  app.set('trust proxy', config.trustProxy);

  app.use(helmet());
  if (config.allowedOrigins.length > 0) {
    app.enableCors({
      origin: config.allowedOrigins,
      credentials: true,
    });
  }
  app.useGlobalFilters(new AllExceptionsFilter());

  if (config.swaggerEnabled) {
    setupGatewaySwagger(app);
  }

  await app.listen(config.port, '0.0.0.0');
  logger.log(`API gateway listening on port ${config.port}`, 'Bootstrap');
}

bootstrap().catch((err) => {
  console.error('Fatal error during bootstrap', err);
  process.exit(1);
});
