import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { Test } from '@nestjs/testing';

async function main(): Promise<void> {
  process.env['NODE_ENV'] = 'test';
  process.env['SKIP_DB_CONNECT'] = 'true';
  process.env['DISABLE_RABBITMQ'] = 'true';
  process.env['SKIP_CONFIG_FETCH'] = 'true';
  process.env['CONFIG_FALLBACK_PATH'] = './config/progression-config.json';
  process.env['DATABASE_URL'] =
    process.env['DATABASE_URL'] ??
    'postgresql://progression:progression_pass@localhost:5438/progression_db';
  process.env['RABBITMQ_URL'] = process.env['RABBITMQ_URL'] ?? 'amqp://guest:guest@localhost:5675';
  process.env['IDENTITY_JWKS_URL'] =
    process.env['IDENTITY_JWKS_URL'] ?? 'http://localhost:3001/.well-known/jwks.json';
  process.env['INTERNAL_API_TOKEN'] =
    process.env['INTERNAL_API_TOKEN'] ?? 'openapi-placeholder-token';
  process.env['CONFIG_SERVICE_URL'] = process.env['CONFIG_SERVICE_URL'] ?? 'http://localhost:3007';
  process.env['VERIFICATION_SERVICE_URL'] =
    process.env['VERIFICATION_SERVICE_URL'] ?? 'http://localhost:3003';
  process.env['WALLET_SERVICE_URL'] = process.env['WALLET_SERVICE_URL'] ?? 'http://localhost:3004';

  const { AppModule } = await import('../src/app.module');
  const { configureApp, createInternalSwaggerDocument, createSwaggerDocument } =
    await import('../src/app.setup');
  const { PrismaService } = await import('../src/prisma/prisma.service');

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(PrismaService)
    .useValue({
      $connect: async () => undefined,
      $disconnect: async () => undefined,
      $queryRaw: async () => [{ '?column?': 1 }],
    })
    .compile();

  const app = moduleRef.createNestApplication({ logger: false });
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
        console.error(`${file.label} is missing. Run: npm run openapi:generate`);
        process.exit(1);
      }
      const committed = fs.readFileSync(file.path, 'utf-8').replace(/\r\n/g, '\n');
      if (committed !== file.content.replace(/\r\n/g, '\n')) {
        console.error(`${file.label} is out of date. Run: npm run openapi:generate`);
        process.exit(1);
      }
    }
    console.log('openapi.json and openapi.internal.json are up to date.');
    return;
  }

  for (const file of files) {
    fs.writeFileSync(file.path, file.content, 'utf-8');
    console.log(`Generated ${file.label} at ${file.path}`);
  }
}

main().catch((err) => {
  console.error('Failed to generate OpenAPI specification', err);
  process.exit(1);
});
