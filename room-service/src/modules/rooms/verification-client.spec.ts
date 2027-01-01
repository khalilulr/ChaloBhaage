import * as http from 'node:http';
import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../common/config/app.config';
import { VerificationClientService } from './verification-client.service';

describe('VerificationClientService (unit)', () => {
  it('returns can_appeal accurately from verification-service and handles 404 or missing URL', async () => {
    const noUrlClient = new VerificationClientService(
      new AppConfig(
        new ConfigService({
          DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
          REDIS_URL: 'redis://localhost:6379',
          RABBITMQ_URL: 'amqp://localhost:5672',
          IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
          INTERNAL_API_TOKEN: 'tok',
          IDENTITY_TIMEOUT_MS: '2000',
        }),
      ),
    );
    expect(await noUrlClient.fetchActivityVerdict('a_1')).toEqual({ kind: 'unavailable' });

    const server = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== 'ver_tok') {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === '/internal/activities/a_can/verdict') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              activity_id: 'a_can',
              verdict: 'flagged',
              review_state: 'decided',
              final_outcome: 'confirmed_suspicious',
              appeal_id: null,
              appeal_status: null,
              can_appeal: true,
            },
            error: null,
          }),
        );
        return;
      }
      if (req.url === '/internal/activities/a_appealed/verdict') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              activity_id: 'a_appealed',
              verdict: 'flagged',
              review_state: 'decided',
              final_outcome: 'confirmed_suspicious',
              appeal_id: 'ap_1',
              appeal_status: 'open',
              can_appeal: false,
            },
            error: null,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const client = new VerificationClientService(
        new AppConfig(
          new ConfigService({
            DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
            REDIS_URL: 'redis://localhost:6379',
            RABBITMQ_URL: 'amqp://localhost:5672',
            IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
            INTERNAL_API_TOKEN: 'tok',
            VERIFICATION_URL: `http://127.0.0.1:${port}`,
            VERIFICATION_TOKEN: 'ver_tok',
            IDENTITY_TIMEOUT_MS: '2000',
          }),
        ),
      );

      expect(await client.fetchActivityVerdict('a_can')).toEqual({
        kind: 'found',
        verdict: {
          activity_id: 'a_can',
          verdict: 'flagged',
          review_state: 'decided',
          final_outcome: 'confirmed_suspicious',
          appeal_id: null,
          appeal_status: null,
          can_appeal: true,
        },
      });
      expect(await client.fetchActivityVerdict('a_appealed')).toEqual({
        kind: 'found',
        verdict: {
          activity_id: 'a_appealed',
          verdict: 'flagged',
          review_state: 'decided',
          final_outcome: 'confirmed_suspicious',
          appeal_id: 'ap_1',
          appeal_status: 'open',
          can_appeal: false,
        },
      });
      expect(await client.fetchActivityVerdict('a_missing')).toEqual({ kind: 'not_found' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
