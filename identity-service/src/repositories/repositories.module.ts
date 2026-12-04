import { Module } from '@nestjs/common';
import { UserRepository } from './user.repository';
import { GuestRepository } from './guest.repository';
import { SessionRepository } from './session.repository';
import { MergeRequestRepository } from './merge-request.repository';

@Module({
  providers: [UserRepository, GuestRepository, SessionRepository, MergeRequestRepository],
  exports: [UserRepository, GuestRepository, SessionRepository, MergeRequestRepository],
})
export class RepositoriesModule {}
