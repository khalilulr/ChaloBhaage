import { Module } from '@nestjs/common';
import { AppConfigModule } from '../common/config/app-config.module';
import { RepositoriesModule } from '../repositories/repositories.module';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxService } from './outbox.service';

@Module({
  imports: [AppConfigModule, RepositoriesModule],
  providers: [OutboxService, OutboxRelayService],
  exports: [OutboxService, OutboxRelayService],
})
export class OutboxModule {}
