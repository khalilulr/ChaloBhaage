import {
  generateAppealId,
  generateAssessmentId,
  generateBlockEventId,
  generateEventId,
  generateReviewId,
} from './generate-id';

describe('Prefixed ULID generators', () => {
  it('generates prefixed ULIDs matching domain prefixes', () => {
    expect(generateAssessmentId()).toMatch(/^as_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(generateReviewId()).toMatch(/^rv_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(generateAppealId()).toMatch(/^ap_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(generateEventId()).toMatch(/^ev_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(generateBlockEventId()).toMatch(/^lb_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
