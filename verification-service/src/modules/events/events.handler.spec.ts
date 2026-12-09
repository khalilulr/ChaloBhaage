import {
  ActivityAssessmentService,
  NonRetryableEventError,
} from '../assessments/activity-assessment.service';
import { ContractValidatorService } from './contract-validator.service';
import { VerificationEventsHandler } from './events.handler';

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
});
