import { Module } from '@nestjs/common';
import { GuestsController } from './guests.controller';
import { GuestsService } from './guests.service';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TokenModule } from '../../domain/token/token.module';

@Module({
  imports: [RepositoriesModule, TokenModule],
  controllers: [GuestsController],
  providers: [GuestsService],
  exports: [GuestsService],
})
export class GuestsModule {}
