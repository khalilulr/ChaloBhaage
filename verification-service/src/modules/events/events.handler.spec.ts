import {
  ActivityAssessmentService,
  NonRetryableEventError,
} from '../assessments/activity-assessment.service';
import { ContractValidatorService } from './contract-validator.service';
import { VerificationEventsHandler } from './events.handler';
import { SubjectLifecycleService } from './subject-lifecycle.service';

describe('VerificationEventsHandler', () => {
  const contracts = new ContractValidatorService();

  it('rejects malformed JSON and invalid contract schemas with NonRetryableEventError', async () => {
    const assessmentService = {
      processSubmitted: jest.fn(),
    } as unknown as ActivityAssessmentService;
    const handler = new VerificationEventsHandler(contracts, assessmentService);

    await expect(handler.handleRaw('activity.submitted', '{bad')).rejects.toThrow(
      NonRetryableEventError,
    );
    await expect(
      handler.handleRaw('activity.submitted', JSON.stringify({ event_id: 'ev_1' })),
    ).rejects.toThrow(NonRetryableEventError);
  });

  it('forwards valid activity.submitted envelope and retryCount to ActivityAssessmentService', async () => {
    const processSubmitted = jest.fn().mockResolvedValue(undefined);
    const handler = new VerificationEventsHandler(contracts, {
      processSubmitted,
    } as unknown as ActivityAssessmentService);

    const envelope = {
      event_id: 'ev_sub_1',
      type: 'activity.submitted',
      version: 1,
      occurred_at: '2026-12-01T06:30:00.000Z',
      producer: 'activity-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'treadmill',
        source: 'sensor',
        started_at: '2026-12-01T06:00:00.000Z',
        ended_at: '2026-12-01T06:25:00.000Z',
        distance_m: 4000,
        reported_distance_m: 4000,
        computed_distance_m: 4000,
        duration_s: 1500,
        steps: 4000,
        avg_pace_s_per_km: 375,
        splits: [375, 375, 375, 375],
        point_count: 0,
        dropped_points: 0,
        device: { model: 'Pixel 8', app_version: '1.0', mock_location: false },
        room_id: null,
        track_available: false,
      },
    };

    await handler.handleRaw('activity.submitted', JSON.stringify(envelope), 2);
    expect(processSubmitted).toHaveBeenCalledWith(envelope, 2);
  });

  it('forwards valid account.merged and subject.deleted envelopes to SubjectLifecycleService', async () => {
    const handleAccountMerged = jest.fn().mockResolvedValue(undefined);
    const handleSubjectDeleted = jest.fn().mockResolvedValue(undefined);
    const handler = new VerificationEventsHandler(
      contracts,
      { processSubmitted: jest.fn() } as unknown as ActivityAssessmentService,
      {
        handleAccountMerged,
        handleSubjectDeleted,
      } as unknown as SubjectLifecycleService,
    );

    const mergeEnvelope = {
      event_id: 'ev_merge_1',
      type: 'account.merged',
      version: 1,
      occurred_at: '2026-12-01T06:30:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_m1',
      payload: { merge_id: 'm_1', guest_id: 'g_1', user_id: 'u_1' },
    };
    await handler.handleRaw('account.merged', JSON.stringify(mergeEnvelope));
    expect(handleAccountMerged).toHaveBeenCalledWith(mergeEnvelope);

    const deletedEnvelope = {
      event_id: 'ev_del_1',
      type: 'subject.deleted',
      version: 1,
      occurred_at: '2026-12-01T06:30:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_d1',
      payload: { subject_id: 'u_1', subject_type: 'user' },
    };
    await handler.handleRaw('subject.deleted', JSON.stringify(deletedEnvelope));
    expect(handleSubjectDeleted).toHaveBeenCalledWith(deletedEnvelope);
  });
});
