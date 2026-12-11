import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';
import { AppConfig } from '../common/config/app.config';
import { TransactionHelper } from '../prisma/transaction.helper';
import { PrismaOutboxRepository } from '../repositories/prisma-outbox.repository';
import { OutboxRelayService } from './outbox-relay.service';

jest.mock('amqplib', () => ({
  connect: jest.fn(),
}));

describe('OutboxRelayService', () => {
  function makeConfig(): AppConfig {
    const cfg = {
      get: <T>(key: string, fallback?: T): T =>
        (key === 'RABBITMQ_URL' ? 'amqp://guest:guest@localhost:5672' : fallback) as T,
    } as unknown as ConfigService;
    return new AppConfig(cfg);
  }

  it('shares a single in-flight connectPromise and stops cleanly when destroyed', async () => {
    const mockChannel = {
      on: jest.fn(),
      assertExchange: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const mockConn = {
      on: jest.fn(),
      createConfirmChannel: jest.fn().mockResolvedValue(mockChannel),
      close: jest.fn().mockResolvedValue(undefined),
    };
    (amqp.connect as jest.Mock).mockResolvedValue(mockConn);

    const txHelper = { runInTransaction: jest.fn() } as unknown as TransactionHelper;
    const outboxRepo = {} as PrismaOutboxRepository;
    const relay = new OutboxRelayService(txHelper, outboxRepo, makeConfig());

    const [c1, c2] = await Promise.all([relay.ensureConnected(), relay.ensureConnected()]);
    expect(c1).toBe(c2);
    expect(amqp.connect).toHaveBeenCalledTimes(1);

    await relay.stop();
    expect(relay.isConnected()).toBe(false);
    await expect(relay.ensureConnected()).rejects.toThrow(/destroyed/);
  });
});
