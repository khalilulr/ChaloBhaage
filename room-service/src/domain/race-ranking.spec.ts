import { computeAdjustedRoomResults, rankRaceResults } from './race-ranking';

describe('race-ranking domain', () => {
  it('ranks timed mode by distance DESC and ties differences strictly under tie_window_m', () => {
    const ranked = rankRaceResults(
      'timed',
      [
        { memberId: 'm3', distanceM: 4990, finishS: null, leftEarly: false },
        { memberId: 'm1', distanceM: 5000, finishS: null, leftEarly: false },
        { memberId: 'm2', distanceM: 4992, finishS: null, leftEarly: false },
        { memberId: 'm4', distanceM: 4500, finishS: null, leftEarly: true },
      ],
      10,
    );

    // m1 (5000) and m2 (4992) diff=8 < 10 -> tied rank 1
    // m3 (4990) diff from leader m1 (5000) = 10 -> NOT under 10 -> rank 3!
    // m4 (4500) -> rank 4
    expect(ranked).toEqual([
      { memberId: 'm1', distanceM: 5000, finishS: null, rank: 1, tied: true, leftEarly: false },
      { memberId: 'm2', distanceM: 4992, finishS: null, rank: 1, tied: true, leftEarly: false },
      { memberId: 'm3', distanceM: 4990, finishS: null, rank: 3, tied: false, leftEarly: false },
      { memberId: 'm4', distanceM: 4500, finishS: null, rank: 4, tied: false, leftEarly: true },
    ]);
  });

  it('ranks distance mode finishers before non-finishers and handles ties in both groups', () => {
    const ranked = rankRaceResults(
      'distance',
      [
        { memberId: 'm_dnf2', distanceM: 3205, finishS: null, leftEarly: true },
        { memberId: 'm_fin2', distanceM: 5000, finishS: 1400, leftEarly: false },
        { memberId: 'm_fin1', distanceM: 5000, finishS: 1400, leftEarly: false },
        { memberId: 'm_fin3', distanceM: 5000, finishS: 1450, leftEarly: false },
        { memberId: 'm_dnf1', distanceM: 3212, finishS: null, leftEarly: true },
        { memberId: 'm_dnf3', distanceM: 1000, finishS: null, leftEarly: true },
      ],
      10,
    );

    expect(ranked).toEqual([
      { memberId: 'm_fin1', distanceM: 5000, finishS: 1400, rank: 1, tied: true, leftEarly: false },
      { memberId: 'm_fin2', distanceM: 5000, finishS: 1400, rank: 1, tied: true, leftEarly: false },
      {
        memberId: 'm_fin3',
        distanceM: 5000,
        finishS: 1450,
        rank: 3,
        tied: false,
        leftEarly: false,
      },
      { memberId: 'm_dnf1', distanceM: 3212, finishS: null, rank: 4, tied: true, leftEarly: true },
      { memberId: 'm_dnf2', distanceM: 3205, finishS: null, rank: 4, tied: true, leftEarly: true },
      { memberId: 'm_dnf3', distanceM: 1000, finishS: null, rank: 6, tied: false, leftEarly: true },
    ]);
  });

  it('excludes disqualified runners from adjusted ranks and podium while keeping ties, pending, under_review, and left states', () => {
    const summary = computeAdjustedRoomResults(
      'distance',
      [
        {
          memberId: 'm1',
          distanceM: 5000,
          finishS: 1100,
          leftEarly: false,
          originalRank: 1,
          storedRank: 1,
          activityId: 'a1',
          activityStatus: 'rejected',
        },
        {
          memberId: 'm2',
          distanceM: 5000,
          finishS: 1200,
          leftEarly: false,
          originalRank: 2,
          storedRank: 2,
          activityId: 'a2',
          activityStatus: 'pending',
        },
        {
          memberId: 'm3',
          distanceM: 5000,
          finishS: 1200,
          leftEarly: false,
          originalRank: 2,
          storedRank: 2,
          activityId: 'a3',
          activityStatus: 'needs_review',
        },
        {
          memberId: 'm4',
          distanceM: 5000,
          finishS: 1300,
          leftEarly: false,
          originalRank: 4,
          storedRank: 4,
          activityId: 'a4',
          activityStatus: 'verified',
        },
        {
          memberId: 'm5',
          distanceM: 1500,
          finishS: null,
          leftEarly: true,
          originalRank: 5,
          storedRank: 5,
          activityId: 'a5',
          activityStatus: 'left',
        },
      ],
      10,
    );

    expect(summary.podiumIds).toEqual(['m2', 'm3', 'm4']);
    expect(summary.pendingVerificationCount).toBe(2);
    expect(summary.items).toEqual([
      expect.objectContaining({
        memberId: 'm2',
        rank: 1,
        originalRank: 2,
        tied: true,
        verificationState: 'pending',
      }),
      expect.objectContaining({
        memberId: 'm3',
        rank: 1,
        originalRank: 2,
        tied: true,
        verificationState: 'under_review',
      }),
      expect.objectContaining({
        memberId: 'm4',
        rank: 3,
        originalRank: 4,
        tied: false,
        verificationState: 'verified',
      }),
      expect.objectContaining({
        memberId: 'm5',
        rank: 4,
        originalRank: 5,
        leftEarly: true,
        verificationState: 'left',
      }),
      expect.objectContaining({
        memberId: 'm1',
        rank: null,
        originalRank: 1,
        tied: false,
        verificationState: 'disqualified',
      }),
    ]);
  });
});
