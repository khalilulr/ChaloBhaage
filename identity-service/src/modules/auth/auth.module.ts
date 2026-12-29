import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { DevPasswordResetSender } from './dev-password-reset-sender.service';
import { PASSWORD_RESET_SENDER } from './password-reset-sender.interface';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TokenModule } from '../../domain/token/token.module';
import { PasswordModule } from '../../domain/password/password.module';
import { ProvidersModule } from '../../domain/providers/providers.module';

@Module({
  imports: [RepositoriesModule, TokenModule, PasswordModule, ProvidersModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    DevPasswordResetSender,
    {
      provide: PASSWORD_RESET_SENDER,
      useExisting: DevPasswordResetSender,
    },
  ],
  exports: [AuthService],
})
export class AuthModule {}
