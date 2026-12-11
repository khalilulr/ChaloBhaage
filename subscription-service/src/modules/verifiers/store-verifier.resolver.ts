import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { PurchaseStore } from '../../domain';
import { AppleVerifier } from './apple.verifier';
import { FakeVerifier } from './fake.verifier';
import { GooglePlayVerifier } from './google-play.verifier';
import { StoreVerifier } from './store-verifier.interface';

@Injectable()
export class StoreVerifierResolver {
  constructor(
    private readonly config: AppConfig,
    private readonly fakeVerifier: FakeVerifier,
    private readonly googlePlayVerifier: GooglePlayVerifier,
    private readonly appleVerifier: AppleVerifier,
  ) {}

  resolve(store: PurchaseStore): StoreVerifier {
    if (store === 'apple') {
      return this.appleVerifier;
    }
    if (store === 'google') {
      return this.config.storeMode === 'live' ? this.googlePlayVerifier : this.fakeVerifier;
    }
    throw AppException.validationFailed('Unsupported store.');
  }
}
