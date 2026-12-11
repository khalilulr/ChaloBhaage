import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import * as express from 'express';
import helmet from 'helmet';
import { AppException } from './common/errors/app.exception';
import { ErrorCode } from './common/errors/error-codes';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor';

export function configureApp(app: INestApplication): void {
  app.use(helmet());
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  app.setGlobalPrefix('admin-api', {
    exclude: ['health/live', 'health/ready', '.well-known/jwks.json'],
  });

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
  app.useGlobalInterceptors(new EnvelopeInterceptor());
}

function filterPaths(doc: OpenAPIObject, keep: (pathKey: string) => boolean): OpenAPIObject {
  const filteredPaths: Record<string, (typeof doc.paths)[string]> = {};
  for (const [k, v] of Object.entries(doc.paths)) {
    if (keep(k)) {
      filteredPaths[k] = v;
    }
  }
  return { ...doc, paths: filteredPaths };
}

export function createSwaggerDocument(app: INestApplication): OpenAPIObject {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Admin Service API')
    .setDescription(
      'Internal admin panel backend under /admin-api (never exposed on public gateway).',
    )
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();
  const full = SwaggerModule.createDocument(app, swaggerConfig);
  return filterPaths(full, (p) => p.startsWith('/admin-api'));
}

export function createInternalSwaggerDocument(app: INestApplication): OpenAPIObject {
  const internalConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Admin Service Operational & Internal API')
    .setDescription('Admin API, JWKS, and health probes.')
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();
  const full = SwaggerModule.createDocument(app, internalConfig);
  return filterPaths(
    full,
    (p) => p.startsWith('/admin-api') || p.startsWith('/health') || p.startsWith('/.well-known'),
  );
}
