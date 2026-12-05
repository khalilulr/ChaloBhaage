/**
 * Normalizes PEM keys loaded from environment variables.
 * Supports real multi-line PEMs, single-line PEMs with literal "\n" sequences,
 * single-line collapsed PEMs without newlines, optional surrounding quotes,
 * and base64-encoded PEM payloads.
 */
export function normalizePemKey(raw: string): string {
  let value = raw.trim();
  if (!value) {
    return '';
  }

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }

  // Decode base64-encoded PEM files (e.g. `base64 -w 0`), when valid PEM markers emerge
  if (!value.includes('-----BEGIN ') && /^[A-Za-z0-9+/=]+$/.test(value)) {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN ') && decoded.includes('-----END ')) {
      value = decoded.trim();
    }
  }

  value = value
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n?/g, '\n')
    .trim();

  const pemMatch = /^(-----BEGIN [A-Z0-9 ]+-----)([\s\S]+?)(-----END [A-Z0-9 ]+-----)$/.exec(value);
  if (!pemMatch) {
    return value;
  }

  const header = pemMatch[1];
  const body = pemMatch[2].replace(/\s+/g, '');
  const footer = pemMatch[3];
  if (!body) {
    return value;
  }

  const lines = body.match(/.{1,64}/g) ?? [];
  return `${header}\n${lines.join('\n')}\n${footer}\n`;
}
