import { Module } from '@nestjs/common';
import { PasswordModule } from '../../domain/password/password.module';
import { TokenModule } from '../../domain/token/token.module';
import { StaffController } from './staff.controller';
import { StaffService } from './staff.service';

@Module({
  imports: [PasswordModule, TokenModule],
  controllers: [StaffController],
  providers: [StaffService],
  exports: [StaffService],
})
export class StaffModule {}
