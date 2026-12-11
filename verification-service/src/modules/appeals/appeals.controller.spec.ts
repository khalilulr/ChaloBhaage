import { AdminAppealsController } from './admin-appeals.controller';
import { AppealsController } from './appeals.controller';
import { AppealsService } from './appeals.service';

describe('Appeals Controllers', () => {
  it('AppealsController creates and reads appeals cleanly', async () => {
    const createdAt = new Date('2026-12-01T06:00:00.000Z');
    const create = jest.fn().mockResolvedValue({
      id: 'ap_1',
      activityId: 'a_1',
      status: 'open',
      createdAt,
    });
    const getForOwner = jest.fn().mockResolvedValue({
      id: 'ap_1',
      activity_id: 'a_1',
      status: 'open',
      created_at: createdAt.toISOString(),
      decided_at: null,
      timeline: [{ stage: 'received', occurred_at: createdAt.toISOString() }],
    });

    const controller = new AppealsController({ create, getForOwner } as unknown as AppealsService);

    expect(
      await controller.createAppeal(
        'a_1',
        { sub: 'u_1', sub_type: 'user', premium: false },
        { reason: 'Valid appeal reason here' },
      ),
    ).toEqual({
      appeal_id: 'ap_1',
      activity_id: 'a_1',
      status: 'open',
      created_at: createdAt.toISOString(),
    });

    expect(
      await controller.getAppeal('ap_1', { sub: 'u_1', sub_type: 'user', premium: false }),
    ).toMatchObject({ id: 'ap_1', status: 'open' });
  });

  it('AdminAppealsController lists and decides appeals', async () => {
    const decidedAt = new Date('2026-12-02T06:00:00.000Z');
    const listAppeals = jest
      .fn()
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    const decide = jest.fn().mockResolvedValue({
      appeal: {
        id: 'ap_1',
        activityId: 'a_1',
        status: 'overturned',
        decidedBy: 'adm_1',
        decidedAt,
      },
      assessment: { finalOutcome: 'cleared' },
    });

    const adminController = new AdminAppealsController({
      listAppeals,
      decide,
    } as unknown as AppealsService);

    expect(await adminController.listAppeals({ status: 'open' })).toEqual({
      items: [],
      next_cursor: null,
      has_more: false,
    });
    expect(
      await adminController.decideAppeal(
        'ap_1',
        { id: 'adm_1', role: 'reviewer' },
        { outcome: 'overturned', note: 'Accepted proof' },
      ),
    ).toEqual({
      appeal_id: 'ap_1',
      activity_id: 'a_1',
      status: 'overturned',
      final_outcome: 'cleared',
      decided_by: 'adm_1',
      decided_at: decidedAt.toISOString(),
    });
  });
});
