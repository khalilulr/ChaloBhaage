import { escapeXml, ShareKind } from '../../domain';

export interface PublicShareHtmlParams {
  kind: ShareKind;
  pageUrl: string;
  imageUrl: string;
  background?: string;
}

/**
 * Builds the public Open Graph HTML page for an active share card.
 * Never embeds maps, map tiles, location text, precise timestamps, owner IDs, or raw coordinates.
 */
export function buildPublicShareHtml(params: PublicShareHtmlParams): string {
  const title = params.kind === 'race' ? 'ChaloBhaage Race Card' : 'ChaloBhaage Run Card';
  const description =
    params.kind === 'race'
      ? 'Finished race summary card on ChaloBhaage.'
      : 'Verified run summary card on ChaloBhaage.';

  const safeTitle = escapeXml(title);
  const safeDescription = escapeXml(description);
  const safePageUrl = escapeXml(params.pageUrl);
  const safeImageUrl = escapeXml(params.imageUrl);
  const safeBg = escapeXml(params.background ?? '#F1EDE4');

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `  <title>${safeTitle}</title>`,
    '  <meta property="og:type" content="website" />',
    `  <meta property="og:title" content="${safeTitle}" />`,
    `  <meta property="og:description" content="${safeDescription}" />`,
    `  <meta property="og:url" content="${safePageUrl}" />`,
    `  <meta property="og:image" content="${safeImageUrl}" />`,
    '  <meta property="og:image:width" content="1080" />',
    '  <meta property="og:image:height" content="1350" />',
    '  <meta name="twitter:card" content="summary_large_image" />',
    `  <meta name="twitter:title" content="${safeTitle}" />`,
    `  <meta name="twitter:description" content="${safeDescription}" />`,
    `  <meta name="twitter:image" content="${safeImageUrl}" />`,
    '  <style>',
    `    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: ${safeBg}; color: #17191B; font-family: system-ui, -apple-system, sans-serif; padding: 24px; }`,
    '    main { max-width: 540px; width: 100%; text-align: center; }',
    '    img { width: 100%; height: auto; border-radius: 16px; box-shadow: 0 12px 32px rgba(23, 25, 27, 0.14); display: block; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main>',
    `    <img src="${safeImageUrl}" alt="${safeTitle}" width="1080" height="1350" />`,
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * Neutral HTML page served with HTTP 410 (revoked/expired/disabled) or 404 (unknown).
 * Never confirms ownership, activity metadata, or removal reason, and sets noindex.
 */
export function buildUnavailableShareHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <meta name="robots" content="noindex, nofollow" />',
    '  <title>Share Card Unavailable</title>',
    '  <style>',
    '    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #F1EDE4; color: #17191B; font-family: system-ui, -apple-system, sans-serif; padding: 24px; }',
    '    main { max-width: 480px; width: 100%; text-align: center; background: #E6E0D3; border: 1px solid #CFC7B6; border-radius: 16px; padding: 32px 24px; }',
    '    h1 { font-size: 20px; margin: 0 0 8px; }',
    '    p { font-size: 15px; color: #5A5E63; margin: 0; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main>',
    '    <h1>Share Card Unavailable</h1>',
    '    <p>This share card is no longer available.</p>',
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}
