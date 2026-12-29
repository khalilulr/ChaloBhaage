import { ConfigService } from '@nestjs/config';
import { MeService } from './me.service';
import { DeletionPurgeJob } from '../../jobs/deletion-purge.job';
import { ErrorCode } from '../../common/errors/error-codes';

describe('MeService & DeletionPurgeJob unit tests', () => {
  const baseUser = {
    id: 'u_me_01',
    email: 'runner@example.com',
    emailVerified: true,
    displayName: 'Runner',
    avatarUrl: null as string | null,
    authProvider: 'email',
    providerSub: null,
    passwordHash: 'hash',
    premium: false,
    heightCm: 175,
    heightUnit: 'cm',
    birthYear: 1995,
    termsAcceptedAt: new Date('2026-12-01T00:00:00.000Z'),
    consentGpsProcessing: true,
    consentAreaRanks: false,
    consentMarketing: false,
    deletionScheduledFor: null as Date | null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    deletedAt: null as Date | null,
  };

  function makeMeService(options?: {
    userOverride?: typeof baseUser;
    guestOverride?: {
      id: string;
      deviceId: string;
      status: string;
      mergedInto: string | null;
      expiresAt: Date;
    } | null;
    tokenSub?: string;
    tokenType?: 'guest' | 'user';
  }) {
    let currentUser = { ...(options?.userOverride ?? baseUser) };
    let currentGuest =
      options && 'guestOverride' in options
        ? options.guestOverride
        : {
            id: 'g_01',
            deviceId: 'dev_01',
            status: 'active',
            mergedInto: null as string | null,
            expiresAt: new Date(Date.now() + 86_400_000),
          };
    const userRepo = {
      findById: jest.fn().mockImplementation(async () => currentUser),
      findPublicProfilesByIds: jest.fn().mockImplementation(async (ids: string[]) =>
        ids.includes(currentUser.id)
          ? [
              {
                id: currentUser.id,
                displayName: currentUser.displayName,
                avatarUrl: currentUser.avatarUrl,
                premium: currentUser.premium,
                consentAreaRanks: currentUser.consentAreaRanks,
              },
            ]
          : [],
      ),
      updateProfile: jest.fn().mockImplementation(async (_id, data: Record<string, unknown>) => {
        const defined = Object.fromEntries(
          Object.entries(data).filter(([, value]) => value !== undefined),
        );
        currentUser = {
          ...currentUser,
          ...defined,
        };
        return currentUser;
      }),
      scheduleDeletion: jest.fn().mockImplementation(async (_id, scheduledFor: Date) => {
        currentUser = { ...currentUser, deletionScheduledFor: scheduledFor };
        return currentUser;
      }),
      cancelDeletion: jest.fn().mockImplementation(async () => {
        currentUser = { ...currentUser, deletionScheduledFor: null };
        return currentUser;
      }),
    };
    const guestRepo = {
      findById: jest.fn().mockImplementation(async () => currentGuest),
      markMergedIfActive: jest.fn().mockImplementation(async (guestId: string, userId: string) => {
        if (currentGuest && currentGuest.id === guestId && currentGuest.status === 'active') {
          currentGuest = { ...currentGuest, status: 'merged', mergedInto: userId };
          return true;
        }
        return false;
      }),
    };
    const mergeRequestRepo = { create: jest.fn().mockResolvedValue({}) };
    const tokenService = {
      verifyAccessToken: jest.fn().mockResolvedValue({
        sub: options?.tokenSub ?? 'g_01',
        sub_type: options?.tokenType ?? 'guest',
        premium: false,
      }),
    };
    const outboxService = { writeEvent: jest.fn().mockResolvedValue('ev_merge_1') };
    const prisma = {
      idempotencyKey: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest
        .fn()
        .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    };
    const service = new MeService(
      userRepo as never,
      guestRepo as never,
      mergeRequestRepo as never,
      tokenService as never,
      outboxService as never,
      prisma as never,
      new ConfigService({ app: { deletion: { graceDays: 7 } } }),
    );
    return {
      service,
      userRepo,
      guestRepo,
      mergeRequestRepo,
      tokenService,
      outboxService,
      getUser: () => currentUser,
    };
  }

  it('returns extended profile fields and updates consents without dropping unset flags', async () => {
    const { service } = makeMeService();
    const subject = { id: baseUser.id, type: 'user' as const, premium: false };

    const updated = await service.updateProfile(subject, {
      display_name: 'Fast Runner',
      avatar_url: 'https://cdn.chalobhaage.in/avatars/u_me_01.png',
      height_cm: 180,
      height_unit: 'ft',
      birth_year: 1994,
      consents: {
        marketing: true,
      },
    });

    expect(updated.display_name).toBe('Fast Runner');
    expect(updated.avatar_url).toBe('https://cdn.chalobhaage.in/avatars/u_me_01.png');
    expect(updated.height_cm).toBe(180);
    expect(updated.height_unit).toBe('ft');
    expect(updated.birth_year).toBe(1994);
    expect(updated.consents).toEqual({
      terms_accepted_at: '2026-12-01T00:00:00.000Z',
      gps_processing: true,
      area_ranks: false,
      marketing: true,
    });
    expect(updated.account_status).toBe('active');
    expect(updated.scheduled_for).toBeNull();
  });

  it('rejects out-of-range future birth_year with VALIDATION_FAILED', async () => {
    const { service } = makeMeService();
    await expect(
      service.updateProfile(
        { id: baseUser.id, type: 'user', premium: false },
        { birth_year: new Date().getUTCFullYear() + 2 },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });
  });

  it('marks pending_deletion (7-day grace) without emitting immediate subject.deleted and allows cancel', async () => {
    const { service, outboxService } = makeMeService();
    const subject = { id: baseUser.id, type: 'user' as const, premium: false };

    const del = await service.deleteAccount(subject);
    expect(del.status).toBe('pending_deletion');
    expect(typeof del.scheduled_for).toBe('string');
    const diffDays = (Date.parse(del.scheduled_for) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(diffDays).toBeGreaterThan(6.9);
    expect(diffDays).toBeLessThanOrEqual(7.01);
    expect(outboxService.writeEvent).not.toHaveBeenCalled();

    const profileDuringGrace = await service.getProfile(subject);
    expect(profileDuringGrace.type).toBe('user');
    if (profileDuringGrace.type === 'user') {
      expect(profileDuringGrace.account_status).toBe('pending_deletion');
      expect(profileDuringGrace.scheduled_for).toBe(del.scheduled_for);
    }

    const cancelled = await service.cancelDeletion(subject);
    expect(cancelled).toEqual({ status: 'active' });

    const profileAfterCancel = await service.getProfile(subject);
    if (profileAfterCancel.type === 'user') {
      expect(profileAfterCancel.account_status).toBe('active');
      expect(profileAfterCancel.scheduled_for).toBeNull();
    }
  });

  it('mergeGuest emits account.merged once and treats repeat calls by same user as idempotent', async () => {
    const { service, outboxService } = makeMeService();
    const subject = { id: baseUser.id, type: 'user' as const, premium: false };

    const first = await service.mergeGuest(subject, {
      guest_id: 'g_01',
      guest_access_token: 'guest.jwt.token',
    });
    expect(first).toEqual({ merge: 'queued' });
    expect(outboxService.writeEvent).toHaveBeenCalledTimes(1);
    expect(outboxService.writeEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        topic: 'account.merged',
        payload: expect.objectContaining({ guest_id: 'g_01', user_id: baseUser.id }),
      }),
    );

    const repeat = await service.mergeGuest(subject, {
      guest_id: 'g_01',
      guest_access_token: 'guest.jwt.token',
    });
    expect(repeat).toEqual({ merge: 'queued' });
    expect(outboxService.writeEvent).toHaveBeenCalledTimes(1);
  });

  it('mergeGuest rejects mismatched token and guest merged into another user', async () => {
    const mismatch = makeMeService({ tokenSub: 'g_other' });
    await expect(
      mismatch.service.mergeGuest(
        { id: baseUser.id, type: 'user', premium: false },
        { guest_id: 'g_01', guest_access_token: 'other.token' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.GUEST_TOKEN_MISMATCH });

    const alreadyOther = makeMeService({
      guestOverride: {
        id: 'g_01',
        deviceId: 'dev_01',
        status: 'merged',
        mergedInto: 'u_someone_else',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await expect(
      alreadyOther.service.mergeGuest(
        { id: baseUser.id, type: 'user', premium: false },
        { guest_id: 'g_01', guest_access_token: 'guest.jwt.token' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.GUEST_ALREADY_MERGED });
  });

  it('DeletionPurgeJob anonymizes overdue scheduled accounts, revokes sessions, and emits subject.deleted', async () => {
    const overdue = {
      ...baseUser,
      deletionScheduledFor: new Date(Date.now() - 60_000),
    };
    const userRepo = {
      findOverdueDeleted: jest.fn().mockResolvedValue([overdue]),
      anonymize: jest.fn().mockResolvedValue(undefined),
    };
    const sessionRepo = {
      revokeBySubject: jest.fn().mockResolvedValue(undefined),
    };
    const outboxService = {
      writeEvent: jest.fn().mockResolvedValue('ev_1'),
    };
    const prisma = {
      $transaction: jest
        .fn()
        .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    };

    const job = new DeletionPurgeJob(
      userRepo as never,
      sessionRepo as never,
      outboxService as never,
      prisma as never,
      new ConfigService({ app: { deletion: { graceDays: 7 } } }),
    );

    await job.handleDeletionPurge();
    expect(userRepo.anonymize).toHaveBeenCalledWith(
      overdue.id,
      expect.anything(),
      expect.any(Date),
    );
    expect(sessionRepo.revokeBySubject).toHaveBeenCalledWith(overdue.id, expect.anything());
    expect(outboxService.writeEvent).toHaveBeenCalledWith(expect.anything(), {
      topic: 'subject.deleted',
      payload: { subject_id: overdue.id, subject_type: 'user' },
    });
  });

  it('supports internal public profile lookup without PII and internal area consent sync', async () => {
    const { service } = makeMeService();
    const updated = await service.updateAreaConsentInternal(baseUser.id, true);
    expect(updated.consent_area_ranks).toBe(true);
    expect(updated).not.toHaveProperty('email');

    const lookup = await service.getPublicProfilesByIds([baseUser.id, 'u_missing']);
    expect(lookup).toHaveLength(1);
    expect(lookup[0]).toEqual({
      id: baseUser.id,
      display_name: baseUser.displayName,
      avatar_url: null,
      premium: false,
      consent_area_ranks: true,
    });
    expect(lookup[0]).not.toHaveProperty('email');
  });
});
