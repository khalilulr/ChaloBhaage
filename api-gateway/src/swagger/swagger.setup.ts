import { INestApplication } from '@nestjs/common';
import { OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import * as fs from 'fs';
import * as path from 'path';
import { AppConfig } from '../config/app.config';

export function resolveGatewayOpenApiPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'openapi.json'),
    path.resolve(__dirname, '..', '..', 'openapi.json'),
    path.resolve(__dirname, '..', '..', '..', 'openapi.json'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Gateway OpenAPI spec not found. Looked in: ${candidates.join(', ')}. Run "npm run openapi:build".`,
  );
}

export function loadGatewayOpenApiDocument(gatewayUrl: string): OpenAPIObject {
  const specPath = resolveGatewayOpenApiPath();
  const raw = fs.readFileSync(specPath, 'utf8');
  const parsed = JSON.parse(raw) as OpenAPIObject;

  parsed.servers = [
    {
      url: gatewayUrl,
      description: 'ChaloBhaage API Gateway',
    },
  ];

  return parsed;
}

export function setupGatewaySwagger(app: INestApplication): OpenAPIObject {
  const config = app.get(AppConfig);
  const document = loadGatewayOpenApiDocument(config.publicUrl);

  SwaggerModule.setup('docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
    },
  });

  return document;
}
