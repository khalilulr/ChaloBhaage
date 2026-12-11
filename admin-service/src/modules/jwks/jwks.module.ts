import { Module } from '@nestjs/common';
import { TokenModule } from '../../domain/token/token.module';
import { JwksController } from './jwks.controller';

@Module({
  imports: [TokenModule],
  controllers: [JwksController],
})
export class JwksModule {}
