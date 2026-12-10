import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { AppConfig } from '../../common/config/app.config';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { SubscriptionPersistenceService } from '../subscriptions/subscription-persistence.service';
import { AppleVerifier } from '../verifiers/apple.verifier';
import { FakeVerifier } from '../verifiers/fake.verifier';
import { GooglePlayVerifier } from '../verifiers/google-play.verifier';
import { StoreVerifierResolver } from '../verifiers/store-verifier.resolver';
import { ContractValidatorService } from './contract-validator.service';

describe('ContractValidatorService', () => {
  const validator = new ContractValidatorService();
  const serviceContractsDir = path.resolve(__dirname, '../../../contracts');
  const rootContractsDir = path.resolve(__dirname, '../../../../contracts');

  it('matches repo-root contracts/ byte for byte', () => {
    const files = fs.readdirSync(serviceContractsDir).filter((f) => f.endsWith('.json'));
    expect(files.sort()).toEqual(['premium.changed.v1.json', 'subject.deleted.v1.json']);

    for (const file of files) {
      const localBytes = fs.readFileSync(path.join(serviceContractsDir, file));
      const rootBytes = fs.readFileSync(path.join(rootContractsDir, file));
      expect(Buffer.compare(localBytes, rootBytes)).toBe(0);
    }
  });

  it('validates premium.changed payloads emitted by SubscriptionPersistenceService against the root schema', async () => {
    const outbox: Array<{ payload: unknown }> = [];
    const client = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      subscription: {
        findMany: jest.fn().mockResolvedValue([
          {
            status: 'active',
            current_period_end: new Date('2027-01-08T12:00:00.000Z'),
          },
        ]),
      },
      userPremium: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
      outbox: {
        create: jest.fn(async ({ data }: { data: { payload: unknown } }) => {
          outbox.push(data);
          return data;
        }),
      },
    };

    const persistence = new SubscriptionPersistenceService(
      client as unknown as PrismaService,
      { runInTransaction: jest.fn() } as unknown as TransactionHelper,
      new StoreVerifierResolver(
        { storeMode: 'fake' } as AppConfig,
        new FakeVerifier(),
        {} as GooglePlayVerifier,
        new AppleVerifier(),
      ),
    );

    const now = new Date('2026-12-09T12:00:00.000Z');
    await persistence.recomputeUserPremiumInTx(client as never, 'u_1', {
      now,
      traceId: 'tr_contract',
    });

    expect(outbox).toHaveLength(1);
    expect(validator.validate('premium.changed', outbox[0].payload)).toEqual({ valid: true });

    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const rootSchema = JSON.parse(
      fs.readFileSync(path.join(rootContractsDir, 'premium.changed.v1.json'), 'utf8'),
    ) as Record<string, unknown>;
    const validateRoot = ajv.compile(rootSchema);
    expect(validateRoot(outbox[0].payload)).toBe(true);
  });

  it('validates valid premium.changed and subject.deleted envelopes', () => {
    expect(
      validator.validate('premium.changed', {
        event_id: 'ev_1',
        type: 'premium.changed',
        version: 1,
        occurred_at: '2026-12-09T12:00:00.000Z',
        producer: 'subscription-service',
        trace_id: 'tr_1',
        payload: {
          user_id: 'u_1',
          premium: true,
          premium_until: '2027-01-08T12:00:00.000Z',
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('premium.changed', {
        event_id: 'ev_2',
        type: 'premium.changed',
        version: 1,
        occurred_at: '2026-12-09T12:00:00.000Z',
        producer: 'subscription-service',
        trace_id: 'tr_2',
        payload: {
          user_id: 'u_1',
          premium: false,
          premium_until: null,
        },
      }),
    ).toEqual({ valid: true });

    expect(
      validator.validate('subject.deleted', {
        event_id: 'ev_3',
        type: 'subject.deleted',
        version: 1,
        occurred_at: '2026-12-09T12:00:00.000Z',
        producer: 'identity-service',
        trace_id: 'tr_3',
        payload: {
          subject_id: 'u_1',
          subject_type: 'user',
        },
      }),
    ).toEqual({ valid: true });
  });

  it('rejects malformed premium.changed payloads and unknown event types', () => {
    const missingUntil = validator.validate('premium.changed', {
      event_id: 'ev_4',
      type: 'premium.changed',
      version: 1,
      occurred_at: '2026-12-09T12:00:00.000Z',
      producer: 'subscription-service',
      trace_id: 'tr_4',
      payload: {
        user_id: 'u_1',
        premium: true,
      },
    });
    expect(missingUntil.valid).toBe(false);

    const wrongProducer = validator.validate('premium.changed', {
      event_id: 'ev_5',
      type: 'premium.changed',
      version: 1,
      occurred_at: '2026-12-09T12:00:00.000Z',
      producer: 'other-service',
      trace_id: 'tr_5',
      payload: {
        user_id: 'u_1',
        premium: false,
        premium_until: null,
      },
    });
    expect(wrongProducer.valid).toBe(false);

    expect(validator.validate('unknown.event', {}).valid).toBe(false);
  });
});
