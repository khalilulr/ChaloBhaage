import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/errors/app.exception';
import {
  StoreVerifier,
  VerifiedSubscription,
  VerifyReceiptInput,
} from './store-verifier.interface';

@Injectable()
export class AppleVerifier implements StoreVerifier {
  async verify(_input: VerifyReceiptInput): Promise<VerifiedSubscription> {
    throw AppException.notImplemented('Apple App Store verification is not implemented.');
  }
}
