import { generateKeyPairSync } from 'crypto';
import { Logger } from '@nestjs/common';
import { FcmServiceAccount } from '../../common/config/app.config';
import { FcmPushProvider, classifyFcmHttpError } from './fcm-push.provider';
import { LogPushProvider, maskDeviceToken } from './log-push.provider';

describe('PushProviders', () => {
  describe('LogPushProvider', () => {
    it('logs with masked token and returns sent result', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const provider = new LogPushProvider();

      const res = await provider.send({
        token: 'fcm-device-token-1234567890',
        platform: 'android',
        title: 'ChaloBhaage',
        body: 'Run verified',
        data: { kind: 'activity.verified', activity_id: 'act_1' },
      });

      expect(res.status).toBe('sent');
      if (res.status === 'sent') {
        expect(res.messageId).toMatch(/^log_/);
      }
      expect(logSpy).toHaveBeenCalledTimes(1);
      const loggedObj = logSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(loggedObj.token_suffix).toBe('***7890');
      expect(JSON.stringify(loggedObj)).not.toContain('fcm-device-token-1234567890');
      logSpy.mockRestore();
    });

    it('returns invalid_token for empty token and masks short tokens', async () => {
      const provider = new LogPushProvider();
      expect(maskDeviceToken('short')).toBe('***');
      expect(
        await provider.send({
          token: '   ',
          platform: 'ios',
          title: 'ChaloBhaage',
          body: 'Run verified',
        }),
      ).toEqual({ status: 'invalid_token', error: 'Empty device token.' });
    });
  });

  describe('FcmPushProvider', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const serviceAccount: FcmServiceAccount = {
      project_id: 'chalobhaage-test',
      client_email: 'fcm-worker@chalobhaage-test.iam.gserviceaccount.com',
      private_key: privateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    };

    const jsonResponse = (
      status: number,
      body: unknown,
      headers: Record<string, string> = {},
    ): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
      });

    it('obtains an OAuth access token via RS256 JWT assertion, caches it, and sends FCM HTTP v1 payload', async () => {
      let currentMs = 1_700_000_000_000;
      const calls: Array<{ url: string; init?: RequestInit }> = [];

      const fetchMock: typeof fetch = jest.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        calls.push({ url, init });
        if (url === serviceAccount.token_uri) {
          return jsonResponse(200, {
            access_token: 'oauth_tok_1',
            expires_in: 3600,
            token_type: 'Bearer',
          });
        }
        return jsonResponse(200, {
          name: 'projects/chalobhaage-test/messages/msg_123',
        });
      });

      const provider = new FcmPushProvider(serviceAccount, {
        fetchFn: fetchMock,
        nowMs: () => currentMs,
      });

      const first = await provider.send({
        token: 'dev-token-abc',
        platform: 'android',
        title: 'ChaloBhaage',
        body: 'Level 3 cleared',
        data: { kind: 'level.cleared', level: '3' },
      });
      expect(first).toEqual({
        status: 'sent',
        messageId: 'projects/chalobhaage-test/messages/msg_123',
      });

      // Second call within cache window reuses cached OAuth token
      currentMs += 60_000;
      const second = await provider.send({
        token: 'dev-token-def',
        platform: 'ios',
        title: 'ChaloBhaage',
        body: 'New badge',
      });
      expect(second.status).toBe('sent');

      // 1 OAuth call + 2 FCM calls
      expect(calls).toHaveLength(3);
      expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
      expect(String(calls[0]?.init?.body)).toContain(
        'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer',
      );
      expect(calls[1]?.url).toBe(
        'https://fcm.googleapis.com/v1/projects/chalobhaage-test/messages:send',
      );
      const sentBody = JSON.parse(String(calls[1]?.init?.body)) as {
        message: {
          token: string;
          notification: { title: string; body: string };
          data?: Record<string, string>;
        };
      };
      expect(sentBody).toEqual({
        message: {
          token: 'dev-token-abc',
          notification: { title: 'ChaloBhaage', body: 'Level 3 cleared' },
          data: { kind: 'level.cleared', level: '3' },
        },
      });
    });

    it('refreshes OAuth token once on 401 and retries send', async () => {
      let tokenCount = 0;
      let fcmAttempts = 0;

      const fetchMock: typeof fetch = jest.fn(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === serviceAccount.token_uri) {
          tokenCount += 1;
          return jsonResponse(200, { access_token: `tok_${tokenCount}`, expires_in: 3600 });
        }
        fcmAttempts += 1;
        if (fcmAttempts === 1) {
          return jsonResponse(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
        }
        return jsonResponse(200, { name: 'projects/chalobhaage-test/messages/retried_ok' });
      });

      const provider = new FcmPushProvider(serviceAccount, { fetchFn: fetchMock });
      const res = await provider.send({
        token: 'dev-token-1',
        platform: 'android',
        title: 'ChaloBhaage',
        body: 'Run verified',
      });

      expect(res).toEqual({
        status: 'sent',
        messageId: 'projects/chalobhaage-test/messages/retried_ok',
      });
      expect(tokenCount).toBe(2);
      expect(fcmAttempts).toBe(2);
    });

    it('maps UNREGISTERED and invalid registration token responses to invalid_token', async () => {
      const unregisteredFetch: typeof fetch = jest.fn(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === serviceAccount.token_uri) {
          return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
        }
        return jsonResponse(404, {
          error: {
            code: 404,
            message: 'Requested entity was not found.',
            status: 'NOT_FOUND',
            details: [
              {
                '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                errorCode: 'UNREGISTERED',
              },
            ],
          },
        });
      });

      const provider = new FcmPushProvider(serviceAccount, { fetchFn: unregisteredFetch });
      const res = await provider.send({
        token: 'stale-token',
        platform: 'android',
        title: 'ChaloBhaage',
        body: 'Run verified',
      });
      expect(res.status).toBe('invalid_token');

      expect(
        classifyFcmHttpError(
          400,
          JSON.stringify({
            error: {
              code: 400,
              message: 'The registration token is not a valid FCM registration token',
              status: 'INVALID_ARGUMENT',
            },
          }),
          null,
        ).status,
      ).toBe('invalid_token');

      expect(
        classifyFcmHttpError(
          400,
          JSON.stringify({
            error: {
              code: 400,
              message: 'Invalid data payload key',
              status: 'INVALID_ARGUMENT',
            },
          }),
          null,
        ).status,
      ).toBe('fatal_error');
    });

    it('maps 429, 503, and transport errors to retryable_error', async () => {
      expect(
        classifyFcmHttpError(
          429,
          JSON.stringify({
            error: {
              code: 429,
              message: 'Quota exceeded',
              status: 'RESOURCE_EXHAUSTED',
              details: [{ errorCode: 'QUOTA_EXCEEDED' }],
            },
          }),
          '15',
        ),
      ).toEqual({
        status: 'retryable_error',
        error: 'QUOTA_EXCEEDED: Quota exceeded',
        retryAfterMs: 15_000,
      });

      expect(classifyFcmHttpError(503, 'Service unavailable', null).status).toBe('retryable_error');

      const failingFetch: typeof fetch = jest.fn(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === serviceAccount.token_uri) {
          return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
        }
        throw new Error('ECONNRESET');
      });

      const provider = new FcmPushProvider(serviceAccount, { fetchFn: failingFetch });
      const res = await provider.send({
        token: 'dev-token-1',
        platform: 'android',
        title: 'ChaloBhaage',
        body: 'Run verified',
      });
      expect(res.status).toBe('retryable_error');
    });
  });
});
