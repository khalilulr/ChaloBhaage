import { Module } from '@nestjs/common';
import { UserRepository } from './user.repository';
import { GuestRepository } from './guest.repository';
import { SessionRepository } from './session.repository';
import { MergeRequestRepository } from './merge-request.repository';
import { PasswordResetTokenRepository } from './password-reset-token.repository';

@Module({
  providers: [
    UserRepository,
    GuestRepository,
    SessionRepository,
    MergeRequestRepository,
    PasswordResetTokenRepository,
  ],
  exports: [
    UserRepository,
    GuestRepository,
    SessionRepository,
    MergeRequestRepository,
    PasswordResetTokenRepository,
  ],
})
export class RepositoriesModule {}
