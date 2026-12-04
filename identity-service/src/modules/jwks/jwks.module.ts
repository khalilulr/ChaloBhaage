import { Module } from '@nestjs/common';
import { JwksController } from './jwks.controller';
import { TokenModule } from '../../domain/token/token.module';

@Module({
  imports: [TokenModule],
  controllers: [JwksController],
})
export class JwksModule {}
