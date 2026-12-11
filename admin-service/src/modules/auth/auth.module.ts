import { Module } from '@nestjs/common';
import { PasswordModule } from '../../domain/password/password.module';
import { TokenModule } from '../../domain/token/token.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { MeController } from './me.controller';
import { AdminSeedService } from './seed.service';

@Module({
  imports: [PasswordModule, TokenModule],
  controllers: [AuthController, MeController],
  providers: [AuthService, AdminSeedService],
  exports: [AuthService, AdminSeedService],
})
export class AuthModule {}
