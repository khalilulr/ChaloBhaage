import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import * as express from 'express';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor';

/**
 * Applies security middleware, selective body parsing, global prefix,
 * validation pipe, exception filter, and response envelope.
 */
export function configureApp(app: INestApplication): void {
  app.use(helmet());

  // Use default 1 MB JSON parser on every route except POST /v1/activities,
  // which performs auth-first, streaming size-capped gunzip + JSON parsing.
  const jsonParser = express.json({ limit: '1mb' });
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const normalizedPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    if (req.method === 'POST' && normalizedPath === '/v1/activities') {
      next();
      return;
    }
    jsonParser(req, res, next);
  });

  app.setGlobalPrefix('v1', {
    exclude: ['health/live', 'health/ready', 'metrics', 'internal/(.*)'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: false,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new EnvelopeInterceptor());
}

export function createSwaggerDocument(app: INestApplication): OpenAPIObject {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Activity Service')
    .setDescription('Receives, validates, and serves activity sessions (runs, walks, treadmill).')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const full = SwaggerModule.createDocument(app, swaggerConfig);
  const publicPaths: typeof full.paths = {};
  for (const [routePath, pathItem] of Object.entries(full.paths)) {
    if (!routePath.startsWith('/internal')) {
      publicPaths[routePath] = pathItem;
    }
  }
  return {
    ...full,
    paths: publicPaths,
  };
}

export function createInternalSwaggerDocument(app: INestApplication): OpenAPIObject {
  const internalConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Activity Service (Internal API)')
    .setDescription('Service-to-service endpoints authenticated via X-Internal-Token.')
    .setVersion('1.0')
    .addApiKey({ type: 'apiKey', in: 'header', name: 'X-Internal-Token' }, 'internal-token')
    .build();
  const full = SwaggerModule.createDocument(app, internalConfig);
  const internalPaths: typeof full.paths = {};
  for (const [routePath, pathItem] of Object.entries(full.paths)) {
    if (routePath.startsWith('/internal')) {
      internalPaths[routePath] = pathItem;
    }
  }
  return {
    ...full,
    paths: internalPaths,
  };
}
