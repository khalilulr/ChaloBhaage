import sharp from 'sharp';
import { encodePolyline } from './polyline';
import {
  buildCardSvg,
  CARD_COLORS,
  CARD_HEIGHT,
  CARD_WIDTH,
  CardRenderError,
  InvalidIncludeError,
  InvalidThemeError,
  renderShareCard,
  truncateLabel,
  validateIncludeOptions,
} from './renderer';
import { RenderCardInput } from './types';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SAMPLE_POINTS = [
  { lat: 28.61391, lng: 77.20902 },
  { lat: 28.61642, lng: 77.21155 },
  { lat: 28.61918, lng: 77.20841 },
  { lat: 28.62105, lng: 77.21433 },
];

const SAMPLE_POLYLINE = encodePolyline(SAMPLE_POINTS);

function baseInput(overrides: Partial<RenderCardInput> = {}): RenderCardInput {
  return {
    kind: 'run',
    title: 'Morning Loop',
    include: ['route', 'pace', 'coins'],
    distance_m: 5120,
    duration_s: 1500,
    avg_pace_s_per_km: 293,
    coins_awarded: 40,
    route_polyline: SAMPLE_POLYLINE,
    date_iso: '2026-12-10T05:00:00.000Z',
    ...overrides,
  };
}

describe('Share card renderer', () => {
  it('renders a valid 1080x1350 PNG with chalk background', async () => {
    const png = await renderShareCard(baseInput());

    expect(png.subarray(0, 8)).toEqual(PNG_MAGIC);

    const metadata = await sharp(png).metadata();
    expect(metadata.format).toBe('png');
    expect(metadata.width).toBe(CARD_WIDTH);
    expect(metadata.height).toBe(CARD_HEIGHT);

    // Sample pixel in bottom-right margin to confirm chalk background #F1EDE4 (241, 237, 228)
    const raw = await sharp(png).ensureAlpha().raw().toBuffer();
    const x = 1040;
    const y = 1300;
    const idx = (y * CARD_WIDTH + x) * 4;
    expect(raw[idx]).toBe(241);
    expect(raw[idx + 1]).toBe(237);
    expect(raw[idx + 2]).toBe(228);
  });

  it('uses the required palette and never includes map tiles, street names, or coordinate text', () => {
    const svg = buildCardSvg(baseInput());

    expect(svg).toContain(CARD_COLORS.background);
    expect(svg).toContain(CARD_COLORS.text);
    expect(svg).toContain(CARD_COLORS.accent);
    expect(svg).toContain(CARD_COLORS.routeLine);

    // Must never embed map tiles or external image elements (ignoring SVG XMLNS)
    const svgWithoutXmlns = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
    expect(svgWithoutXmlns).not.toMatch(/<image\b/i);
    expect(svgWithoutXmlns).not.toMatch(/https?:\/\//i);
    expect(svgWithoutXmlns).not.toMatch(/openstreetmap|mapbox|googlemaps|tile/i);

    // Must never expose raw geographic lat/lng coordinate text
    for (const pt of SAMPLE_POINTS) {
      expect(svg).not.toContain(pt.lat.toFixed(3));
      expect(svg).not.toContain(pt.lng.toFixed(3));
    }
    expect(svg).not.toMatch(/\b(lat|lng|latitude|longitude)\b/i);
    expect(svg).not.toMatch(/°\s*[NSEW]/i);
  });

  it('respects each include option exclusively', async () => {
    const routeOnlySvg = buildCardSvg(baseInput({ include: ['route'] }));
    expect(routeOnlySvg).toContain('<path ');
    expect(routeOnlySvg).not.toContain('PACE');
    expect(routeOnlySvg).not.toContain('COINS');
    expect(routeOnlySvg).not.toContain('PODIUM');

    const paceOnlySvg = buildCardSvg(baseInput({ include: ['pace'] }));
    expect(paceOnlySvg).not.toContain('<path ');
    expect(paceOnlySvg).toContain('PACE');
    expect(paceOnlySvg).toContain('4:53 /KM');
    expect(paceOnlySvg).not.toContain('COINS');
    expect(paceOnlySvg).not.toContain('PODIUM');

    const coinsOnlySvg = buildCardSvg(baseInput({ include: ['coins'] }));
    expect(coinsOnlySvg).not.toContain('<path ');
    expect(coinsOnlySvg).not.toContain('PACE');
    expect(coinsOnlySvg).toContain('COINS');
    expect(coinsOnlySvg).toContain('+40');
    expect(coinsOnlySvg).not.toContain('PODIUM');

    const podiumOnlySvg = buildCardSvg(
      baseInput({
        kind: 'race',
        include: ['podium'],
        podium: [
          { rank: 1, name: 'Aarav', finish_s: 1210 },
          { rank: 2, name: 'Meera', finish_s: 1245 },
          { rank: 3, name: 'Kabir', finish_s: 1300 },
        ],
      }),
    );
    expect(podiumOnlySvg).not.toContain('<path ');
    expect(podiumOnlySvg).not.toContain('PACE');
    expect(podiumOnlySvg).not.toContain('COINS');
    expect(podiumOnlySvg).toContain('PODIUM');
    expect(podiumOnlySvg).toContain('#1');
    expect(podiumOnlySvg).toContain('Aarav');

    const minimalPng = await renderShareCard(baseInput({ include: [] }));
    expect(minimalPng.subarray(0, 8)).toEqual(PNG_MAGIC);
  });

  it('rejects unknown include options and unsupported themes', () => {
    expect(() => validateIncludeOptions(['route', 'elevation'])).toThrow(InvalidIncludeError);
    expect(() => buildCardSvg(baseInput({ include: ['unknown' as unknown as 'route'] }))).toThrow(
      InvalidIncludeError,
    );
    expect(() => buildCardSvg(baseInput({ theme: 'neon' as unknown as 'default' }))).toThrow(
      InvalidThemeError,
    );
  });

  it('handles empty, single-point, identical-point, and straight routes cleanly', async () => {
    const emptySvg = buildCardSvg(baseInput({ include: ['route'], route_polyline: '' }));
    expect(emptySvg).toContain('NO ROUTE DATA');
    expect(emptySvg).not.toContain('NaN');

    const nullSvg = buildCardSvg(baseInput({ include: ['route'], route_polyline: null }));
    expect(nullSvg).toContain('NO ROUTE DATA');

    const singlePoint = encodePolyline([{ lat: 28.6139, lng: 77.209 }]);
    const singleSvg = buildCardSvg(baseInput({ include: ['route'], route_polyline: singlePoint }));
    expect(singleSvg).not.toContain('NaN');
    expect(singleSvg).toContain('<circle ');

    const identicalPoints = encodePolyline([
      { lat: 28.6139, lng: 77.209 },
      { lat: 28.6139, lng: 77.209 },
    ]);
    const identicalSvg = buildCardSvg(
      baseInput({ include: ['route'], route_polyline: identicalPoints }),
    );
    expect(identicalSvg).not.toContain('NaN');
    expect(identicalSvg).toContain('<circle ');

    const verticalLine = encodePolyline([
      { lat: 28.61, lng: 77.209 },
      { lat: 28.62, lng: 77.209 },
    ]);
    const verticalPng = await renderShareCard(
      baseInput({ include: ['route'], route_polyline: verticalLine }),
    );
    expect(verticalPng.subarray(0, 8)).toEqual(PNG_MAGIC);
  });

  it('truncates long titles and podium names and escapes XML characters', async () => {
    const longTitle = 'SuperUltraMarathonRunnerWithAnExceptionallyLongDisplayName & <Team>';
    const longMember = 'RunnerWithAnExtremelyLongNameThatMustNotOverflow';

    expect(truncateLabel(longTitle, 24).length).toBeLessThanOrEqual(24);
    expect(truncateLabel(longTitle, 24)).toMatch(/\.\.\.$/);

    const svg = buildCardSvg(
      baseInput({
        kind: 'race',
        title: longTitle,
        include: ['podium'],
        podium: [
          { rank: 1, name: `${longMember} <1>`, finish_s: 980 },
          { rank: 2, name: 'Short & Sweet', finish_s: 1005 },
        ],
      }),
    );

    expect(svg).not.toContain(longTitle);
    expect(svg).not.toContain(longMember);
    expect(svg).toContain('...');
    expect(svg).toContain('Short &amp; Sweet');

    const png = await renderShareCard(
      baseInput({
        kind: 'race',
        title: longTitle,
        include: ['podium'],
        podium: [{ rank: 1, name: `${longMember} <1>`, finish_s: 980 }],
      }),
    );
    expect(png.subarray(0, 8)).toEqual(PNG_MAGIC);
  });

  it('wraps rasterizer failures in CardRenderError', async () => {
    await expect(
      renderShareCard(baseInput(), async () => {
        throw new Error('sharp libvips crash');
      }),
    ).rejects.toThrow(CardRenderError);

    await expect(renderShareCard(baseInput(), async () => Buffer.alloc(0))).rejects.toThrow(
      CardRenderError,
    );
  });

  it('formats hours, null metrics, empty podium, and horizontal routes cleanly', async () => {
    const horizontalLine = encodePolyline([
      { lat: 28.61, lng: 77.2 },
      { lat: 28.61, lng: 77.22 },
    ]);
    const svg = buildCardSvg(
      baseInput({
        kind: 'race',
        include: ['route', 'pace', 'coins', 'podium'],
        route_polyline: horizontalLine,
        duration_s: 3665,
        distance_m: null,
        avg_pace_s_per_km: null,
        coins_awarded: null,
        podium: [],
        date_iso: 'invalid-date',
      }),
    );
    expect(svg).toContain('0.00 KM');
    expect(svg).toContain('1:01:05');
    expect(svg).toContain('--:-- /KM');
    expect(svg).toContain('+0');
    expect(svg).toContain('NO FINISHERS');

    const tiedSvg = buildCardSvg(
      baseInput({
        kind: 'race',
        include: ['podium'],
        podium: [{ rank: 1, name: 'Runner One', distance_m: 5000, tied: true }],
      }),
    );
    expect(tiedSvg).toContain('#1T');
    expect(tiedSvg).toContain('5.00 KM');
  });
});
