import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AppConfig } from '../common/config/app.config';

function appendPoolLimit(url: string, poolMax: number): string {
  if (!url || url.includes('connection_limit=')) {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}connection_limit=${poolMax}`;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(private readonly config: AppConfig) {
    super({
      datasources: {
        db: { url: appendPoolLimit(config.databaseUrl, config.dbPoolMax) },
      },
    });
  }

  async onModuleInit(): Promise<void> {
    if (process.env['SKIP_DB_CONNECT'] === 'true') {
      return;
    }
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.$connect();
        return;
      } catch (err) {
        if (attempt === maxAttempts) throw err;
        this.logger.warn(
          { attempt, err: err instanceof Error ? err.message : String(err) },
          'Database connect failed; retrying',
        );
        await new Promise((r) => setTimeout(r, attempt * 500));
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect().catch(() => undefined);
  }
}
