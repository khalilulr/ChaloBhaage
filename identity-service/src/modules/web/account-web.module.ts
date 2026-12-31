import { Module } from '@nestjs/common';
import { TokenModule } from '../../domain/token/token.module';
import { AuthModule } from '../auth/auth.module';
import { MeModule } from '../me/me.module';
import { AccountWebController } from './account-web.controller';

@Module({
  imports: [AuthModule, MeModule, TokenModule],
  controllers: [AccountWebController],
})
export class AccountWebModule {}
