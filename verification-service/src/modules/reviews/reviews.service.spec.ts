import { ContractValidatorService } from '../events/contract-validator.service';
import { ReviewsService } from './reviews.service';

describe('ReviewsService (unit)', () => {
  it('publishes activity.rejected v1 outbox event when reviewer decides confirmed_suspicious', async () => {
    const assessment = {
      id: 'as_1',
      activityId: 'a_race_1',
      ownerId: 'u_1',
      ownerType: 'user',
      activityType: 'run',
      startedAt: new Date('2026-12-10T06:00:00.000Z'),
      endedAt: new Date('2026-12-10T06:20:00.000Z'),
      distanceM: 5000,
      durationS: 1200,
      avgPaceSPerKm: 240,
      roomId: 'room_99',
      riskScore: 0.92,
      riskLevel: 'high',
      signals: {},
      analysis: {},
      trackFingerprint: null,
      configVersion: 3,
      modelVersion: 'v1',
      verdict: 'flagged',
      reviewState: 'open',
      finalOutcome: null,
      decidedAt: null,
      createdAt: new Date('2026-12-10T06:21:00.000Z'),
    };

    const insertedOutbox: Array<{ id: string; topic: string; payload: Record<string, unknown> }> =
      [];
    const tx = {
      review: {
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: data.id,
            outcome: data.outcome,
            note: data.note,
            createdAt: data.createdAt,
          }),
        ),
      },
      assessment: {
        update: jest
          .fn()
          .mockImplementation(({ data }) => Promise.resolve({ ...assessment, ...data })),
      },
    };

    const contracts = new ContractValidatorService();
    const service = new ReviewsService(
      {} as never,
      {
        runInTransaction: <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
      } as never,
      {
        findById: jest.fn().mockResolvedValue(assessment),
        findByIdForUpdate: jest.fn().mockResolvedValue(assessment),
        applyClearedBaseline: jest.fn(),
      } as never,
      {
        lockUserCounter: jest.fn().mockResolvedValue(undefined),
        recordConfirmedSuspicious: jest.fn().mockResolvedValue(undefined),
      } as never,
      {
        insertIdempotent: jest.fn().mockImplementation((input) => {
          insertedOutbox.push(input);
          return Promise.resolve(undefined);
        }),
      } as never,
      contracts,
      { getConfig: jest.fn().mockReturnValue({ risk_thresholds: {} }) } as never,
    );

    const res = await service.decide({
      assessmentId: 'as_1',
      reviewerId: 'adm_1',
      outcome: 'confirmed_suspicious',
      note: 'Simulated GPS speed impossible on loop',
      now: new Date('2026-12-10T07:00:00.000Z'),
      traceId: 'tr_rej_1',
    });

    expect(res.publishedEventType).toBe('activity.rejected');
    expect(insertedOutbox).toHaveLength(1);
    expect(insertedOutbox[0].topic).toBe('activity.rejected');
    expect(insertedOutbox[0].id).toBe('ev_a_race_1_rejected');
    expect(contracts.validate('activity.rejected', insertedOutbox[0].payload)).toEqual({
      valid: true,
    });
    expect(insertedOutbox[0].payload).toMatchObject({
      type: 'activity.rejected',
      version: 1,
      producer: 'verification-service',
      payload: {
        activity_id: 'a_race_1',
        owner_id: 'u_1',
        room_id: 'room_99',
        source: 'review',
      },
    });
  });
});
