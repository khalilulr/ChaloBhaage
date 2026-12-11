import { Global, Module } from '@nestjs/common';
import { InternalTokenGuard } from './internal-token.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { JwtVerifierService } from './jwt-verifier.service';
import { UserOnlyGuard } from './user-only.guard';

@Global()
@Module({
  providers: [JwtVerifierService, JwtAuthGuard, UserOnlyGuard, InternalTokenGuard],
  exports: [JwtVerifierService, JwtAuthGuard, UserOnlyGuard, InternalTokenGuard],
})
export class GuardsModule {}
