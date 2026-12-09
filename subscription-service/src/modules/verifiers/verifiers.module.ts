import { Module } from '@nestjs/common';
import { AppleVerifier } from './apple.verifier';
import { FakeVerifier } from './fake.verifier';
import { StoreVerifierResolver } from './store-verifier.resolver';

@Module({
  providers: [FakeVerifier, AppleVerifier, StoreVerifierResolver],
  exports: [FakeVerifier, AppleVerifier, StoreVerifierResolver],
})
export class VerifiersModule {}
