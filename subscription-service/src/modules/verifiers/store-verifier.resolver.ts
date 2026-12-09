import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { AppException } from '../../common/errors/app.exception';
import { PurchaseStore } from '../../domain';
import { AppleVerifier } from './apple.verifier';
import { FakeVerifier } from './fake.verifier';
import { StoreVerifier } from './store-verifier.interface';

@Injectable()
export class StoreVerifierResolver {
  constructor(
    private readonly config: AppConfig,
    private readonly fakeVerifier: FakeVerifier,
    private readonly appleVerifier: AppleVerifier,
  ) {}

  resolve(store: PurchaseStore): StoreVerifier {
    if (store === 'apple') {
      return this.appleVerifier;
    }
    if (store === 'google') {
      if (this.config.storeMode === 'fake') {
        return this.fakeVerifier;
      }
      throw AppException.notImplemented('Live GooglePlayVerifier will be wired in Step 3.');
    }
    throw AppException.validationFailed('Unsupported store.');
  }
}
