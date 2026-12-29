import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkCommittedOpenApiSpec } from '../scripts/build-openapi';
import { checkStaticDocsHtml } from '../scripts/export-docs';

describe('OpenAPI & static docs staleness checks (openapi:check)', () => {
  const committedOpenApiPath = path.resolve(__dirname, '../openapi.json');
  const committedHtmlPath = path.resolve(__dirname, '../docs/api-docs.html');

  it('passes (ok: true) on the unmodified committed openapi.json', async () => {
    const result = await checkCommittedOpenApiSpec(committedOpenApiPath);
    expect(result).toEqual({ ok: true });
  });

  it('fails with an out-of-date message when openapi.json has been modified', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-openapi-'));
    const modifiedPath = path.join(tmpDir, 'openapi.json');
    try {
      const parsed = JSON.parse(
        fs.readFileSync(committedOpenApiPath, 'utf8'),
      ) as {
        info: { version: string };
      };
      parsed.info.version = '0.0.0-stale';
      fs.writeFileSync(
        modifiedPath,
        `${JSON.stringify(parsed, null, 2)}\n`,
        'utf8',
      );

      const result = await checkCommittedOpenApiSpec(modifiedPath);
      expect(result).toEqual({
        ok: false,
        reason: 'openapi.json is out of date, run npm run openapi:build',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes on the unmodified docs/api-docs.html and fails when stale', () => {
    expect(
      checkStaticDocsHtml(committedHtmlPath, committedOpenApiPath),
    ).toEqual({ ok: true });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-docs-'));
    const staleHtmlPath = path.join(tmpDir, 'api-docs.html');
    try {
      fs.writeFileSync(staleHtmlPath, '<html>stale</html>', 'utf8');
      expect(checkStaticDocsHtml(staleHtmlPath, committedOpenApiPath)).toEqual({
        ok: false,
        reason: 'docs/api-docs.html is out of date, run npm run docs:export',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
