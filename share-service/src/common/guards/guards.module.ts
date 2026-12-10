import { Global, Module } from '@nestjs/common';
import { InternalTokenGuard } from './internal-token.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { UserOnlyGuard } from './user-only.guard';

@Global()
@Module({
  providers: [JwtAuthGuard, UserOnlyGuard, InternalTokenGuard],
  exports: [JwtAuthGuard, UserOnlyGuard, InternalTokenGuard],
})
export class GuardsModule {}
