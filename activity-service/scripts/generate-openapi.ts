import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp, createSwaggerDocument } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

async function main(): Promise<void> {
  // Provide safe placeholder env vars so schema generation works without Postgres/Docker
  process.env['NODE_ENV'] = process.env['NODE_ENV'] ?? 'test';
  process.env['DATABASE_URL'] =
    process.env['DATABASE_URL'] ?? 'postgresql://activity:activity_pass@localhost:5433/activity_db';
  process.env['RABBITMQ_URL'] =
    process.env['RABBITMQ_URL'] ?? 'amqp://guest:guest@localhost:5673';
  process.env['S3_BUCKET'] = process.env['S3_BUCKET'] ?? 'chalobhaage-tracks';
  process.env['S3_ACCESS_KEY'] = process.env['S3_ACCESS_KEY'] ?? 'minioadmin';
  process.env['S3_SECRET_KEY'] = process.env['S3_SECRET_KEY'] ?? 'minioadmin';
  process.env['IDENTITY_JWKS_URL'] =
    process.env['IDENTITY_JWKS_URL'] ?? 'http://localhost:3001/.well-known/jwks.json';
  process.env['INTERNAL_API_TOKEN'] =
    process.env['INTERNAL_API_TOKEN'] ?? 'openapi-placeholder-token';

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(PrismaService)
    .useValue({
      $connect: async () => undefined,
      $disconnect: async () => undefined,
    })
    .compile();

  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureApp(app);
  const document = createSwaggerDocument(app);
  const formatted = `${JSON.stringify(document, null, 2)}\n`;
  await app.close();

  const outPath = path.resolve(__dirname, '../openapi.json');
  const isCheck = process.argv.includes('--check');

  if (isCheck) {
    if (!fs.existsSync(outPath)) {
      console.error('openapi.json is missing. Run `npm run openapi:generate` and commit it.');
      process.exit(1);
    }
    const committed = fs.readFileSync(outPath, 'utf-8').replace(/\r\n/g, '\n');
    if (committed !== formatted.replace(/\r\n/g, '\n')) {
      console.error('openapi.json is out of date. Run `npm run openapi:generate` and commit it.');
      process.exit(1);
    }
    console.log('openapi.json is up to date.');
    return;
  }

  fs.writeFileSync(outPath, formatted, 'utf-8');
  console.log(`Generated ${outPath}`);
}

main().catch((err) => {
  console.error('Failed to generate OpenAPI specification', err);
  process.exit(1);
});
