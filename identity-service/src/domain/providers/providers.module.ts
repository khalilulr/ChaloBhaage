import { Module } from '@nestjs/common';
import { GoogleVerifierService } from './google-verifier.service';
import { AppleVerifierService } from './apple-verifier.service';
import { GOOGLE_VERIFIER, APPLE_VERIFIER } from './provider-verifier.interface';

@Module({
  providers: [
    GoogleVerifierService,
    AppleVerifierService,
    {
      provide: GOOGLE_VERIFIER,
      useExisting: GoogleVerifierService,
    },
    {
      provide: APPLE_VERIFIER,
      useExisting: AppleVerifierService,
    },
  ],
  exports: [GoogleVerifierService, AppleVerifierService, GOOGLE_VERIFIER, APPLE_VERIFIER],
})
export class ProvidersModule {}
