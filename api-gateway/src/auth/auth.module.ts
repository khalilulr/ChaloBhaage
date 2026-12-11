import { Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { JwksVerifierService } from './jwks-verifier.service';

@Module({
  providers: [AppConfig, JwksVerifierService],
  exports: [AppConfig, JwksVerifierService],
})
export class AuthModule {}
