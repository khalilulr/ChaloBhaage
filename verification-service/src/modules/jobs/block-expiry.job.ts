import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CountersService } from '../counters/counters.service';

@Injectable()
export class BlockExpiryJob {
  private readonly logger = new Logger(BlockExpiryJob.name);

  constructor(private readonly countersService: CountersService) {}

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async handleCron(): Promise<void> {
    const lifted = await this.runOnce();
    if (lifted > 0) {
      this.logger.log({ lifted }, 'Lifted expired user level blocks');
    }
  }

  async runOnce(now = new Date()): Promise<number> {
    return this.countersService.liftExpiredBlocks(now);
  }
}
