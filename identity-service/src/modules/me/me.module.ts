import { Module } from '@nestjs/common';
import { MeController } from './me.controller';
import { InternalUsersController } from './internal-users.controller';
import { MeService } from './me.service';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TokenModule } from '../../domain/token/token.module';

@Module({
  imports: [RepositoriesModule, TokenModule],
  controllers: [MeController, InternalUsersController],
  providers: [MeService],
  exports: [MeService],
})
export class MeModule {}
