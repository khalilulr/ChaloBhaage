import { ConfigService } from '@nestjs/config';
import * as jose from 'jose';
import { AppleVerifierService } from './apple-verifier.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

describe('AppleVerifierService', () => {
  let service: AppleVerifierService;
  const mockClientIds = ['com.chalobhaage.app'];

  beforeEach(() => {
    const configMock = {
      get: (key: string, defaultValue?: unknown) => {
        if (key === 'app.apple.clientIds') return mockClientIds;
        return defaultValue;
      },
    } as unknown as ConfigService;

    service = new AppleVerifierService(configMock);
  });

  it('should throw INVALID_ID_TOKEN when idToken is empty', async () => {
    await expect(service.verify('')).rejects.toThrow(AppException);
  });

  it('should successfully verify Apple ID token with RS256 and extract sub and email', async () => {
    jest.spyOn(jose, 'jwtVerify').mockResolvedValue({
      payload: {
        sub: 'apple-sub-67890',
        email: 'PrivateUser@privaterelay.appleid.com',
        email_verified: 'true',
      },
      protectedHeader: { alg: 'RS256' },
    } as any);

    const result = await service.verify('mock.apple.jwt');
    expect(result.providerSub).toBe('apple-sub-67890');
    expect(result.email).toBe('privateuser@privaterelay.appleid.com');
    expect(result.emailVerified).toBe(true);
    expect(result.displayName).toBeNull(); // Apple name is not inside identity token
  });

  it('should reject tokens with non-RS256 algorithms', async () => {
    jest.spyOn(jose, 'jwtVerify').mockResolvedValue({
      payload: { sub: 'apple-sub' },
      protectedHeader: { alg: 'HS256' },
    } as any);

    await expect(service.verify('hs256.jwt')).rejects.toThrow(AppException);
  });

  it('should throw INVALID_ID_TOKEN when Apple signature verification fails', async () => {
    jest.spyOn(jose, 'jwtVerify').mockRejectedValue(new Error('JWT expired'));

    await expect(service.verify('expired.jwt')).rejects.toThrow(AppException);
  });
});
