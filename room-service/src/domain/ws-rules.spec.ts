import {
  WS_MAX_FRAME_BYTES,
  canAccessPathsChannel,
  downsamplePathPoints,
  evaluateWsRateLimit,
  isMemberSilent,
  isWsFrameOversized,
  parseRoomWsUrl,
} from './ws-rules';

describe('ws-rules domain', () => {
  it('parses main and paths WebSocket URLs with token query parameter', () => {
    expect(parseRoomWsUrl('/rooms/rm_123?token=abc.def')).toEqual({
      roomId: 'rm_123',
      channel: 'main',
      token: 'abc.def',
    });
    expect(parseRoomWsUrl('/rooms/rm_123/paths?token=xyz')).toEqual({
      roomId: 'rm_123',
      channel: 'paths',
      token: 'xyz',
    });
    expect(parseRoomWsUrl('/rooms/rm_123')).toEqual({
      roomId: 'rm_123',
      channel: 'main',
      token: null,
    });
    expect(parseRoomWsUrl('/other/rm_123')).toBeNull();
    expect(parseRoomWsUrl('/rooms/rm_123/extra')).toBeNull();
  });

  it('gates /paths channel to premium signed-in users in non-results_only rooms', () => {
    expect(
      canAccessPathsChannel({
        subjectType: 'user',
        premium: true,
        liveMode: 'live',
        hasGuestMember: false,
      }),
    ).toEqual({ allowed: true });

    expect(
      canAccessPathsChannel({
        subjectType: 'user',
        premium: false,
        liveMode: 'live',
        hasGuestMember: false,
      }),
    ).toMatchObject({ allowed: false, code: 'PRO_REQUIRED' });

    expect(
      canAccessPathsChannel({
        subjectType: 'guest',
        premium: true,
        liveMode: 'live',
        hasGuestMember: false,
      }),
    ).toMatchObject({ allowed: false, code: 'PRO_REQUIRED' });

    expect(
      canAccessPathsChannel({
        subjectType: 'user',
        premium: true,
        liveMode: 'results_only',
        hasGuestMember: true,
      }),
    ).toMatchObject({ allowed: false, code: 'NOT_AVAILABLE' });
  });

  it('downsamples path points cleanly while preserving start and end points', () => {
    const pts = Array.from({ length: 100 }, (_, i) => ({ lat: 12.9 + i * 0.001, lng: 77.5, t: i }));
    expect(downsamplePathPoints(pts, 200)).toHaveLength(100);
    const sampled = downsamplePathPoints(pts, 10);
    expect(sampled).toHaveLength(10);
    expect(sampled[0]).toEqual(pts[0]);
    expect(sampled[sampled.length - 1]).toEqual(pts[pts.length - 1]);
  });

  it('enforces 1 KB frame limit and 10 messages/s rate limit', () => {
    expect(isWsFrameOversized(WS_MAX_FRAME_BYTES)).toBe(false);
    expect(isWsFrameOversized(WS_MAX_FRAME_BYTES + 1)).toBe(true);

    let history: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = evaluateWsRateLimit(history, 1000 + i * 50);
      expect(res.allowed).toBe(true);
      history = res.updatedTimestamps;
    }
    const eleventh = evaluateWsRateLimit(history, 1500);
    expect(eleventh.allowed).toBe(false);

    const afterWindow = evaluateWsRateLimit(history, 2100);
    expect(afterWindow.allowed).toBe(true);
  });

  it('detects member silence past disconnect_hold_s', () => {
    expect(isMemberSilent(10_000, 39_999, 30)).toBe(false);
    expect(isMemberSilent(10_000, 40_000, 30)).toBe(true);
  });
});
