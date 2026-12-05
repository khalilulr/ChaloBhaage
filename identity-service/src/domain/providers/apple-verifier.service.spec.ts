import { ConfigService } from '@nestjs/config';
import * as jose from 'jose';
import { AppleVerifierService } from './apple-verifier.service';
import { AppException } from '../../common/errors/app.exception';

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

  it('should reject missing sub, handle non-Error rejections, boolean/missing email_verified, and empty clientIds', async () => {
    const emptyAudienceConfig = {
      get: (key: string, defaultValue?: unknown) => {
        if (key === 'app.apple.clientIds') return [];
        return defaultValue;
      },
    } as unknown as ConfigService;
    const permissiveService = new AppleVerifierService(emptyAudienceConfig);

    jest.spyOn(jose, 'jwtVerify').mockResolvedValueOnce({
      payload: { email: 'user@example.com' },
      protectedHeader: { alg: 'RS256' },
    } as any);
    await expect(permissiveService.verify('nosub.jwt')).rejects.toThrow(/Missing sub claim/i);

    jest.spyOn(jose, 'jwtVerify').mockResolvedValueOnce({
      payload: { sub: 'apple-sub-bool', email_verified: true },
      protectedHeader: { alg: 'RS256' },
    } as any);
    const resBool = await permissiveService.verify('bool.jwt');
    expect(resBool).toEqual({
      providerSub: 'apple-sub-bool',
      email: null,
      emailVerified: true,
      displayName: null,
    });

    jest.spyOn(jose, 'jwtVerify').mockResolvedValueOnce({
      payload: { sub: 'apple-sub-unverified', email_verified: false },
      protectedHeader: { alg: 'RS256' },
    } as any);
    const resFalse = await permissiveService.verify('unverified.jwt');
    expect(resFalse.emailVerified).toBe(false);

    jest.spyOn(jose, 'jwtVerify').mockRejectedValueOnce('raw-apple-error');
    await expect(permissiveService.verify('rawerr.jwt')).rejects.toThrow(
      /Apple token verification failed/i,
    );
  });
});
