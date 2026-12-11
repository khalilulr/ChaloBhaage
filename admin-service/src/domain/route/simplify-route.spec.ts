import { gzipSync } from 'zlib';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { decodeTrackBuffer, simplifyRouteToTuples } from './simplify-route';

describe('simplify-route & decodeTrackBuffer', () => {
  it('decodes gzipped track JSON and filters invalid points', async () => {
    const rawPoints = [{ lat: 12.9716, lng: 77.5946 }, { lat: 999, lng: 77.5 }, [12.972, 77.595]];
    const gz = gzipSync(Buffer.from(JSON.stringify(rawPoints), 'utf8'));
    const decoded = await decodeTrackBuffer(gz, 1024 * 1024);
    expect(decoded).toEqual([
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.972, lng: 77.595 },
    ]);
  });

  it('rejects oversized uncompressed track (gzip bomb protection) with TRACK_TOO_LARGE', async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({
      lat: 12.9 + i * 0.0001,
      lng: 77.5 + i * 0.0001,
    }));
    const gz = gzipSync(Buffer.from(JSON.stringify(many), 'utf8'));
    await expect(decodeTrackBuffer(gz, 256)).rejects.toMatchObject({
      code: ErrorCode.TRACK_TOO_LARGE,
    });
  });

  it('rejects invalid gzip or invalid JSON payloads', async () => {
    const fakeGz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    await expect(decodeTrackBuffer(fakeGz, 1024)).rejects.toBeInstanceOf(AppException);
    await expect(decodeTrackBuffer(Buffer.from('not-json'), 1024)).rejects.toMatchObject({
      code: ErrorCode.BAD_GATEWAY,
    });
  });

  it('simplifies tracks with > 500 points down to at most 500 [lat, lng] tuples', () => {
    const zigzag = Array.from({ length: 1800 }, (_, i) => ({
      lat: 12.9 + i * 0.0001,
      lng: 77.5 + (i % 2 === 0 ? 0.0005 : -0.0005),
    }));

    const simplified = simplifyRouteToTuples(zigzag, 500);
    expect(simplified.length).toBeLessThanOrEqual(500);
    expect(simplified.length).toBeGreaterThanOrEqual(2);
    expect(simplified[0]).toEqual([zigzag[0].lat, zigzag[0].lng]);
    expect(simplified[simplified.length - 1]).toEqual([
      zigzag[zigzag.length - 1].lat,
      zigzag[zigzag.length - 1].lng,
    ]);
  });

  it('handles empty and <= 2 point tracks cleanly', () => {
    expect(simplifyRouteToTuples([])).toEqual([]);
    expect(simplifyRouteToTuples([{ lat: 10, lng: 20 }])).toEqual([[10, 20]]);
  });
});
