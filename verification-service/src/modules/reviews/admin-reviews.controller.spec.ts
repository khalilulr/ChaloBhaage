import { AdminReviewsController } from './admin-reviews.controller';
import { ReviewsService } from './reviews.service';

describe('AdminReviewsController', () => {
  it('delegates list, detail, and decision cleanly', async () => {
    const listReviews = jest
      .fn()
      .mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    const getReviewDetail = jest.fn().mockResolvedValue({ assessment_id: 'as_1', signals: [] });
    const decide = jest.fn().mockResolvedValue({
      review: { id: 'rv_1', outcome: 'cleared' },
      assessment: { id: 'as_1', reviewState: 'decided', finalOutcome: 'cleared' },
      appeal: null,
      publishedEventType: 'activity.verified',
    });

    const controller = new AdminReviewsController({
      listReviews,
      getReviewDetail,
      decide,
    } as unknown as ReviewsService);

    expect(await controller.listReviews({ status: 'open', limit: 10 })).toEqual({
      items: [],
      next_cursor: null,
      has_more: false,
    });
    expect(await controller.getReviewDetail('as_1')).toEqual({
      assessment_id: 'as_1',
      signals: [],
    });
    expect(
      await controller.decideReview(
        'as_1',
        { id: 'adm_1', role: 'reviewer' },
        { outcome: 'cleared', note: 'Verified route' },
      ),
    ).toEqual({
      review_id: 'rv_1',
      assessment_id: 'as_1',
      outcome: 'cleared',
      review_state: 'decided',
      final_outcome: 'cleared',
      appeal_id: null,
      published_event_type: 'activity.verified',
    });
  });
});
