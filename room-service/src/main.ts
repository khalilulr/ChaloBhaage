import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp, createSwaggerDocument } from './app.setup';
import { AppConfig } from './common/config/app.config';
import { APP_LOGGER, AppLogger } from './common/logger/logger.factory';
import { RoomWsAdapter } from './modules/ws/room-ws.adapter';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: false });
  configureApp(app);
  app.useWebSocketAdapter(new RoomWsAdapter(app));

  const config = app.get(AppConfig);
  const logger = app.get<AppLogger>(APP_LOGGER);

  if (config.nodeEnv !== 'production') {
    SwaggerModule.setup('docs', app, createSwaggerDocument(app));
  }

  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  logger.info({ port: config.port, env: config.nodeEnv }, 'room-service listening');
}

bootstrap().catch((err) => {
  console.error('Failed to start room-service', err);
  process.exit(1);
});
