import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../src/prisma/prisma.service';

async function main(): Promise<void> {
  // Provide safe placeholder env vars BEFORE loading AppModule (ConfigModule validates at import time)
  process.env['NODE_ENV'] = process.env['NODE_ENV'] ?? 'test';
  process.env['DISABLE_RABBITMQ'] = 'true';
  process.env['DATABASE_URL'] =
    process.env['DATABASE_URL'] ?? 'postgresql://activity:activity_pass@localhost:5433/activity_db';
  process.env['RABBITMQ_URL'] = process.env['RABBITMQ_URL'] ?? 'amqp://guest:guest@localhost:5673';
  process.env['S3_BUCKET'] = process.env['S3_BUCKET'] ?? 'chalobhaage-tracks';
  process.env['S3_ACCESS_KEY'] = process.env['S3_ACCESS_KEY'] ?? 'minioadmin';
  process.env['S3_SECRET_KEY'] = process.env['S3_SECRET_KEY'] ?? 'minioadmin';
  process.env['IDENTITY_JWKS_URL'] =
    process.env['IDENTITY_JWKS_URL'] ?? 'http://localhost:3001/.well-known/jwks.json';
  process.env['INTERNAL_API_TOKEN'] =
    process.env['INTERNAL_API_TOKEN'] ?? 'openapi-placeholder-token';

  const { AppModule } = await import('../src/app.module');
  const { configureApp, createInternalSwaggerDocument, createSwaggerDocument } = await import(
    '../src/app.setup'
  );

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

  const publicDoc = createSwaggerDocument(app);
  const internalDoc = createInternalSwaggerDocument(app);
  await app.close();

  const files: Array<{ path: string; label: string; content: string }> = [
    {
      path: path.resolve(__dirname, '../openapi.json'),
      label: 'openapi.json',
      content: `${JSON.stringify(publicDoc, null, 2)}\n`,
    },
    {
      path: path.resolve(__dirname, '../openapi.internal.json'),
      label: 'openapi.internal.json',
      content: `${JSON.stringify(internalDoc, null, 2)}\n`,
    },
  ];

  const isCheck = process.argv.includes('--check');

  if (isCheck) {
    for (const file of files) {
      if (!fs.existsSync(file.path)) {
        console.error(`${file.label} is missing. Run \`npm run openapi:generate\` and commit it.`);
        process.exit(1);
      }
      const committed = fs.readFileSync(file.path, 'utf-8').replace(/\r\n/g, '\n');
      if (committed !== file.content.replace(/\r\n/g, '\n')) {
        console.error(
          `${file.label} is out of date. Run \`npm run openapi:generate\` and commit it.`,
        );
        process.exit(1);
      }
    }
    console.log('openapi.json and openapi.internal.json are up to date.');
    return;
  }

  for (const file of files) {
    fs.writeFileSync(file.path, file.content, 'utf-8');
    console.log(`Generated ${file.path}`);
  }
}

main().catch((err) => {
  console.error('Failed to generate OpenAPI specification', err);
  process.exit(1);
});
