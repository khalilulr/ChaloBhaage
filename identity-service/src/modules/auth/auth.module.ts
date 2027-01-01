import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { PASSWORD_RESET_SENDER } from './password-reset-sender.interface';
import { SmtpPasswordResetSender } from './smtp-password-reset-sender.service';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TokenModule } from '../../domain/token/token.module';
import { PasswordModule } from '../../domain/password/password.module';
import { ProvidersModule } from '../../domain/providers/providers.module';

@Module({
  imports: [RepositoriesModule, TokenModule, PasswordModule, ProvidersModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    SmtpPasswordResetSender,
    {
      provide: PASSWORD_RESET_SENDER,
      useExisting: SmtpPasswordResetSender,
    },
  ],
  exports: [AuthService],
})
export class AuthModule {}
