import { Module } from '@nestjs/common';
import { AppleVerifier } from './apple.verifier';
import { FakeVerifier } from './fake.verifier';
import {
  GOOGLE_ACCESS_TOKEN_PROVIDER,
  ServiceAccountTokenProvider,
} from './google-access-token.provider';
import { FetchGoogleHttpClient, GOOGLE_HTTP_CLIENT } from './google-http.client';
import { GooglePlayVerifier } from './google-play.verifier';
import { StoreVerifierResolver } from './store-verifier.resolver';

@Module({
  providers: [
    FetchGoogleHttpClient,
    { provide: GOOGLE_HTTP_CLIENT, useExisting: FetchGoogleHttpClient },
    ServiceAccountTokenProvider,
    { provide: GOOGLE_ACCESS_TOKEN_PROVIDER, useExisting: ServiceAccountTokenProvider },
    FakeVerifier,
    GooglePlayVerifier,
    AppleVerifier,
    StoreVerifierResolver,
  ],
  exports: [
    FakeVerifier,
    GooglePlayVerifier,
    AppleVerifier,
    StoreVerifierResolver,
    GOOGLE_HTTP_CLIENT,
    GOOGLE_ACCESS_TOKEN_PROVIDER,
  ],
})
export class VerifiersModule {}
