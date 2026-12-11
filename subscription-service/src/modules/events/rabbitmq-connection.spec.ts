import * as amqp from 'amqplib';
import { AppConfig } from '../../common/config/app.config';
import { MetricsService } from '../../common/metrics/metrics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { EventConsumerService } from './event-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { SubscriptionEventsHandler } from './subscription-events.handler';

jest.mock('amqplib', () => ({
  connect: jest.fn(),
}));

describe('RabbitMQ Connection Coalescing (OutboxRelayService & EventConsumerService)', () => {
  const config = {
    rabbitmqUrl: 'amqp://guest:guest@localhost:5672',
    outboxPollIntervalMs: 1000,
    outboxBatchSize: 50,
    consumerPrefetch: 10,
    retryDelaysMs: [1000],
  } as unknown as AppConfig;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('OutboxRelayService.ensureConnected coalesces two concurrent calls into one amqp.connect and both resolve', async () => {
    const fakeChannel = {
      on: jest.fn(),
      assertExchange: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const fakeConn = {
      on: jest.fn(),
      createConfirmChannel: jest.fn().mockResolvedValue(fakeChannel),
      close: jest.fn().mockResolvedValue(undefined),
    };

    let resolveConnect!: (c: typeof fakeConn) => void;
    (amqp.connect as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const relay = new OutboxRelayService(
      {} as PrismaService,
      {} as TransactionHelper,
      config,
      new MetricsService(),
    );

    const p1 = relay.ensureConnected();
    const p2 = relay.ensureConnected();
    expect(p1).toBe(p2);
    expect(amqp.connect).toHaveBeenCalledTimes(1);

    resolveConnect(fakeConn);
    const [ch1, ch2] = await Promise.all([p1, p2]);
    expect(ch1).toBe(fakeChannel);
    expect(ch2).toBe(fakeChannel);

    // Subsequent call returns immediately without reconnecting
    const ch3 = await relay.ensureConnected();
    expect(ch3).toBe(fakeChannel);
    expect(amqp.connect).toHaveBeenCalledTimes(1);

    // Destroyed relay does nothing
    await relay.stop();
    expect(await relay.ensureConnected()).toBeNull();
    expect(amqp.connect).toHaveBeenCalledTimes(1);
  });

  it('EventConsumerService.connectAndConsume coalesces two concurrent calls into one amqp.connect and respects stop()', async () => {
    const fakeChannel = {
      on: jest.fn(),
      prefetch: jest.fn().mockResolvedValue(undefined),
      assertExchange: jest.fn().mockResolvedValue(undefined),
      assertQueue: jest.fn().mockResolvedValue(undefined),
      bindQueue: jest.fn().mockResolvedValue(undefined),
      consume: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const fakeConn = {
      on: jest.fn(),
      createConfirmChannel: jest.fn().mockResolvedValue(fakeChannel),
      close: jest.fn().mockResolvedValue(undefined),
    };

    let resolveConnect!: (c: typeof fakeConn) => void;
    (amqp.connect as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const consumer = new EventConsumerService(
      config,
      {} as SubscriptionEventsHandler,
      new MetricsService(),
    );

    const p1 = consumer.connectAndConsume();
    const p2 = consumer.connectAndConsume();
    expect(p1).toBe(p2);
    expect(amqp.connect).toHaveBeenCalledTimes(1);

    resolveConnect(fakeConn);
    await Promise.all([p1, p2]);

    await consumer.connectAndConsume();
    expect(amqp.connect).toHaveBeenCalledTimes(1);

    await consumer.stop();
    await consumer.connectAndConsume();
    expect(amqp.connect).toHaveBeenCalledTimes(1);
  });
});
