import { Module } from '@nestjs/common';
import { MeController } from './me.controller';
import { InternalUsersController } from './internal-users.controller';
import { MeService } from './me.service';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TokenModule } from '../../domain/token/token.module';
import { InternalTokenGuard } from '../../common/guards/internal-token.guard';

@Module({
  imports: [RepositoriesModule, TokenModule],
  controllers: [MeController, InternalUsersController],
  providers: [MeService, InternalTokenGuard],
  exports: [MeService],
})
export class MeModule {}
