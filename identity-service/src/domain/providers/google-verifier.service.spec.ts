import { ConfigService } from '@nestjs/config';
import { GoogleVerifierService } from './google-verifier.service';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

describe('GoogleVerifierService', () => {
  let service: GoogleVerifierService;
  const mockClientIds = ['test-google-client-id.apps.googleusercontent.com'];

  beforeEach(() => {
    const configMock = {
      get: (key: string, defaultValue?: unknown) => {
        if (key === 'app.google.clientIds') return mockClientIds;
        return defaultValue;
      },
    } as unknown as ConfigService;

    service = new GoogleVerifierService(configMock);
  });

  it('should throw INVALID_ID_TOKEN when idToken is empty', async () => {
    await expect(service.verify('')).rejects.toThrow(AppException);
    try {
      await service.verify('');
    } catch (err: unknown) {
      expect((err as AppException).code).toBe(ErrorCode.INVALID_ID_TOKEN);
    }
  });

  it('should successfully verify a valid Google ID token when OAuth client verifies payload', async () => {
    // Mock the internal OAuth2Client.verifyIdToken
    const mockPayload = {
      sub: 'google-sub-12345',
      email: 'Riya@example.com',
      email_verified: true,
      name: 'Riya Sharma',
    };

    jest.spyOn((service as any).client, 'verifyIdToken').mockResolvedValue({
      getPayload: () => mockPayload,
    } as any);

    const result = await service.verify('valid.google.jwt');
    expect(result.providerSub).toBe('google-sub-12345');
    expect(result.email).toBe('riya@example.com'); // Lowercase normalized
    expect(result.emailVerified).toBe(true);
    expect(result.displayName).toBe('Riya Sharma');
  });

  it('should throw INVALID_ID_TOKEN when Google verification fails', async () => {
    jest
      .spyOn((service as any).client, 'verifyIdToken')
      .mockRejectedValue(new Error('Token signature invalid'));

    await expect(service.verify('bad.jwt')).rejects.toThrow(AppException);
    try {
      await service.verify('bad.jwt');
    } catch (err: unknown) {
      expect((err as AppException).code).toBe(ErrorCode.INVALID_ID_TOKEN);
    }
  });

  it('should throw INVALID_ID_TOKEN when payload or sub is missing, and handle non-Error rejections', async () => {
    jest.spyOn((service as any).client, 'verifyIdToken').mockResolvedValueOnce({
      getPayload: () => undefined,
    } as any);
    await expect(service.verify('empty-payload.jwt')).rejects.toThrow(
      /Invalid Google token payload/i,
    );

    jest
      .spyOn((service as any).client, 'verifyIdToken')
      .mockRejectedValueOnce('network-string-err');
    await expect(service.verify('network.jwt')).rejects.toThrow(
      /Google token verification failed/i,
    );
  });

  it('should normalize missing email, unverified email, given_name fallback, and empty clientIds', async () => {
    const emptyAudienceConfig = {
      get: (key: string, defaultValue?: unknown) => {
        if (key === 'app.google.clientIds') return [];
        return defaultValue;
      },
    } as unknown as ConfigService;
    const permissiveService = new GoogleVerifierService(emptyAudienceConfig);

    const spy = jest
      .spyOn((permissiveService as any).client, 'verifyIdToken')
      .mockResolvedValueOnce({
        getPayload: () => ({
          sub: 'google-sub-noemail',
          given_name: 'Aarav',
        }),
      } as any);

    const first = await permissiveService.verify('valid.noemail.jwt');
    expect(spy).toHaveBeenCalledWith({ idToken: 'valid.noemail.jwt', audience: undefined });
    expect(first).toEqual({
      providerSub: 'google-sub-noemail',
      email: null,
      emailVerified: false,
      displayName: 'Aarav',
    });

    spy.mockResolvedValueOnce({
      getPayload: () => ({ sub: 'google-sub-noname' }),
    } as any);
    const second = await permissiveService.verify('valid.noname.jwt');
    expect(second.displayName).toBe('Google User');
  });
});
