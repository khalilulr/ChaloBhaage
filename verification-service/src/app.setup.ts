import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor';

/**
 * Applies security middleware, global `/v1` prefix (excluding operational,
 * internal, and admin routes), strict DTO validation, exception envelope,
 * and success response envelope.
 */
export function configureApp(app: INestApplication): void {
  app.use(helmet());

  app.setGlobalPrefix('v1', {
    exclude: ['health/live', 'health/ready', 'metrics', 'internal/(.*)', 'admin/(.*)'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new EnvelopeInterceptor());
}

export function createSwaggerDocument(app: INestApplication): OpenAPIObject {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('ChaloBhaage – Verification Service')
    .setDescription(
      'Anti-cheat verification, human review queue, appeals, and suspicious-run level blocks.',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const full = SwaggerModule.createDocument(app, swaggerConfig);
  const publicPaths: typeof full.paths = {};
  for (const [routePath, pathItem] of Object.entries(full.paths)) {
    if (!routePath.startsWith('/internal') && !routePath.startsWith('/admin')) {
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
    .setTitle('ChaloBhaage – Verification Service (Internal & Admin API)')
    .setDescription(
      'Service-to-service endpoints (/internal, X-Internal-Token) and admin review/appeal endpoints (/admin, X-Internal-Token + X-Admin-Id + X-Admin-Role).',
    )
    .setVersion('1.0')
    .addApiKey({ type: 'apiKey', in: 'header', name: 'X-Internal-Token' }, 'internal-token')
    .build();
  const full = SwaggerModule.createDocument(app, internalConfig);
  const servicePaths: typeof full.paths = {};
  for (const [routePath, pathItem] of Object.entries(full.paths)) {
    if (routePath.startsWith('/internal') || routePath.startsWith('/admin')) {
      servicePaths[routePath] = pathItem;
    }
  }
  return {
    ...full,
    paths: servicePaths,
  };
}
