import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { AssessmentRepository } from '../assessments/assessment.repository';
import { AdminUsersController } from './admin-users.controller';
import { CountersService } from './counters.service';
import { InternalVerificationController } from './internal-verification.controller';
import { MeLevelAccessController } from './me-level-access.controller';

describe('Counters & Level-Access Controllers', () => {
  it('MeLevelAccessController returns account_required for guests and access state for users', async () => {
    const getLevelAccess = jest.fn().mockResolvedValue({
      levels_available: true,
      blocked: false,
      blocked_until: null,
      confirmed_count: 0,
      reason: null,
    });
    const controller = new MeLevelAccessController({
      getLevelAccess,
    } as unknown as CountersService);

    expect(
      await controller.getMyLevelAccess({ sub: 'g_1', sub_type: 'guest', premium: false }),
    ).toEqual({
      levels_available: false,
      reason: 'account_required',
      blocked_until: null,
    });
    expect(getLevelAccess).not.toHaveBeenCalled();

    expect(
      await controller.getMyLevelAccess({ sub: 'u_1', sub_type: 'user', premium: false }),
    ).toEqual({
      levels_available: true,
      reason: null,
      blocked_until: null,
    });
    expect(getLevelAccess).toHaveBeenCalledWith('u_1');
  });

  it('InternalVerificationController returns user level access and activity verdict or 404', async () => {
    const countersService = {
      getLevelAccess: jest.fn().mockResolvedValue({
        levels_available: false,
        blocked: true,
        blocked_until: '2027-01-01T00:00:00.000Z',
        confirmed_count: 3,
        reason: 'suspicious_limit',
      }),
    } as unknown as CountersService;
    const assessmentRepo = {
      findByActivityId: jest
        .fn()
        .mockResolvedValueOnce({
          id: 'as_1',
          activityId: 'a_1',
          ownerId: 'u_1',
          ownerType: 'user',
          verdict: 'verified',
          riskScore: 0,
          riskLevel: 'low',
          reviewState: 'none',
          finalOutcome: null,
          decidedAt: null,
          createdAt: new Date(),
          configVersion: 1,
          modelVersion: '2.0.0',
        })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'as_2',
          activityId: 'a_2',
          ownerId: 'u_1',
          ownerType: 'user',
          verdict: 'flagged',
          riskScore: 85,
          riskLevel: 'high',
          reviewState: 'decided',
          finalOutcome: 'confirmed_suspicious',
          decidedAt: new Date(),
          createdAt: new Date(),
          configVersion: 1,
          modelVersion: '2.0.0',
        })
        .mockResolvedValueOnce({
          id: 'as_2',
          activityId: 'a_2',
          ownerId: 'u_1',
          ownerType: 'user',
          verdict: 'flagged',
          riskScore: 85,
          riskLevel: 'high',
          reviewState: 'decided',
          finalOutcome: 'confirmed_suspicious',
          decidedAt: new Date(),
          createdAt: new Date(),
          configVersion: 1,
          modelVersion: '2.0.0',
        }),
    } as unknown as AssessmentRepository;

    const prisma = {
      appeal: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 'ap_2', status: 'open' }),
      },
    };

    const controller = new InternalVerificationController(
      countersService,
      assessmentRepo,
      prisma as never,
      { appealWindowDays: 14 } as never,
    );
    expect(await controller.getUserLevelAccess('u_1')).toMatchObject({
      user_id: 'u_1',
      levels_available: false,
      blocked: true,
    });
    expect(await controller.getActivityVerdict('a_1')).toMatchObject({
      activity_id: 'a_1',
      verdict: 'verified',
      risk_score: 0,
      can_appeal: false,
    });
    await expect(controller.getActivityVerdict('a_missing')).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    } as Partial<AppException>);
    expect(await controller.getActivityVerdict('a_2')).toMatchObject({
      activity_id: 'a_2',
      can_appeal: true,
      appeal_status: null,
    });
    expect(await controller.getActivityVerdict('a_2')).toMatchObject({
      activity_id: 'a_2',
      can_appeal: false,
      appeal_status: 'open',
    });
  });

  it('AdminUsersController validates note on unblock-levels and returns profile', async () => {
    const manualUnblock = jest.fn().mockResolvedValue({
      userId: 'u_1',
      confirmedCount: 0,
      blockedUntil: null,
    });
    const getRiskProfile = jest.fn().mockResolvedValue({ user_id: 'u_1' });
    const controller = new AdminUsersController({
      manualUnblock,
      getRiskProfile,
    } as unknown as CountersService);

    expect(await controller.getRiskProfile('u_1')).toEqual({ user_id: 'u_1' });
    await expect(
      controller.unblockLevels('u_1', { id: 'adm_1', role: 'support' }, { note: '' }),
    ).rejects.toMatchObject({ code: ErrorCode.NOTE_REQUIRED });

    expect(
      await controller.unblockLevels(
        'u_1',
        { id: 'adm_1', role: 'support' },
        { note: 'Manual support unblock' },
      ),
    ).toEqual({
      user_id: 'u_1',
      blocked: false,
      blocked_until: null,
      confirmed_count: 0,
    });
  });
});
