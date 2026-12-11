import { rankRaceResults } from './race-ranking';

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
});
