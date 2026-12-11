import { INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { ValidationError } from 'class-validator';
import helmet from 'helmet';
import { AppException, ValidationErrorDetail } from './common/errors/app.exception';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { EnvelopeInterceptor } from './common/interceptors/envelope.interceptor';

function flattenValidationErrors(errors: ValidationError[], parent = ''): ValidationErrorDetail[] {
  const out: ValidationErrorDetail[] = [];
  for (const err of errors) {
    const field = parent ? `${parent}.${err.property}` : err.property;
    if (err.constraints) {
      for (const [rule, msg] of Object.entries(err.constraints)) {
        out.push({ field, rule: rule.toUpperCase(), message: msg });
      }
    }
    if (err.children && err.children.length > 0) {
      out.push(...flattenValidationErrors(err.children, field));
    }
  }
  return out;
}

export function configureApp(app: INestApplication): void {
  app.use(helmet());
  app.setGlobalPrefix('v1', {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
      { path: 'metrics', method: RequestMethod.GET },
      { path: 'internal/(.*)', method: RequestMethod.ALL },
      { path: 'admin/(.*)', method: RequestMethod.ALL },
      { path: 'webhooks/(.*)', method: RequestMethod.ALL },
    ],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: (errors: ValidationError[]) =>
        AppException.validationFailed(
          'Request validation failed.',
          flattenValidationErrors(errors),
        ),
    }),
  );

  app.useGlobalInterceptors(new EnvelopeInterceptor());
  app.useGlobalFilters(new AllExceptionsFilter());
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
  const config = new DocumentBuilder()
    .setTitle('ChaloBhaage Subscription Service Public API')
    .setDescription('Subscription verification, status, and restore endpoints.')
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();
  const full = SwaggerModule.createDocument(app, config);
  return filterPaths(
    full,
    (p) => !p.startsWith('/internal') && !p.startsWith('/admin') && !p.startsWith('/webhooks'),
  );
}

export function createInternalSwaggerDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('ChaloBhaage Subscription Service Internal & Admin API')
    .setDescription('Internal premium lookup, admin grants/revokes, and store webhook endpoints.')
    .setVersion('0.1.0')
    .addApiKey({ type: 'apiKey', name: 'X-Internal-Token', in: 'header' }, 'internal-token')
    .build();
  const full = SwaggerModule.createDocument(app, config);
  return filterPaths(
    full,
    (p) =>
      p.startsWith('/internal') ||
      p.startsWith('/admin') ||
      p.startsWith('/webhooks') ||
      p.startsWith('/health'),
  );
}
