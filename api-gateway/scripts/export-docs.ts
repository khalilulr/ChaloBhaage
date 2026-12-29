import * as fs from 'fs';
import * as path from 'path';

function escapeScriptTag(raw: string): string {
  return raw.replace(/<\/script/gi, '<\\/script');
}

function escapeStyleTag(raw: string): string {
  return raw.replace(/<\/style/gi, '<\\/style');
}

export function buildStaticDocsHtml(
  openApiPath = path.resolve(__dirname, '../openapi.json'),
): string {
  if (!fs.existsSync(openApiPath)) {
    throw new Error(
      `OpenAPI spec not found at ${openApiPath}. Run "npm run openapi:build" first.`,
    );
  }

  const specJson = JSON.parse(fs.readFileSync(openApiPath, 'utf8')) as Record<
    string,
    unknown
  >;
  const specSerialized = escapeScriptTag(JSON.stringify(specJson));

  const cssPath = require.resolve('swagger-ui-dist/swagger-ui.css');
  const bundleJsPath = require.resolve(
    'swagger-ui-dist/swagger-ui-bundle.js',
  );
  const presetJsPath = require.resolve(
    'swagger-ui-dist/swagger-ui-standalone-preset.js',
  );

  const swaggerCss = escapeStyleTag(fs.readFileSync(cssPath, 'utf8'));
  const bundleJs = escapeScriptTag(fs.readFileSync(bundleJsPath, 'utf8'));
  const presetJs = escapeScriptTag(fs.readFileSync(presetJsPath, 'utf8'));

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ChaloBhaage API Gateway — Unified API Docs</title>
    <style>
      html { box-sizing: border-box; overflow-y: scroll; }
      *, *:before, *:after { box-sizing: inherit; }
      body { margin: 0; background: #fafafa; }
    </style>
    <style>${swaggerCss}</style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script>${bundleJs}</script>
    <script>${presetJs}</script>
    <script>
      window.onload = function () {
        var spec = ${specSerialized};
        window.ui = SwaggerUIBundle({
          spec: spec,
          dom_id: '#swagger-ui',
          deepLinking: true,
          persistAuthorization: true,
          presets: [
            SwaggerUIBundle.presets.apis,
            SwaggerUIStandalonePreset,
          ],
          plugins: [SwaggerUIBundle.plugins.DownloadUrl],
          layout: 'StandaloneLayout',
        });
      };
    </script>
  </body>
</html>
`;
}

export function checkStaticDocsHtml(
  htmlPath = path.resolve(__dirname, '../docs/api-docs.html'),
  openApiPath = path.resolve(__dirname, '../openapi.json'),
): { ok: true } | { ok: false; reason: string } {
  if (!fs.existsSync(htmlPath)) {
    return {
      ok: false,
      reason: 'docs/api-docs.html is out of date, run npm run docs:export',
    };
  }

  const expected = buildStaticDocsHtml(openApiPath).replace(/\r\n/g, '\n');
  const actual = fs.readFileSync(htmlPath, 'utf8').replace(/\r\n/g, '\n');

  if (actual !== expected) {
    return {
      ok: false,
      reason: 'docs/api-docs.html is out of date, run npm run docs:export',
    };
  }

  return { ok: true };
}

function main(): void {
  const isCheck = process.argv.includes('--check');
  const openApiPath = path.resolve(__dirname, '../openapi.json');
  const htmlPath = path.resolve(__dirname, '../docs/api-docs.html');

  if (isCheck) {
    const result = checkStaticDocsHtml(htmlPath, openApiPath);
    if (!result.ok) {
      console.error(result.reason);
      process.exit(1);
    }
    console.log('api-gateway/docs/api-docs.html is up to date.');
    return;
  }

  const html = buildStaticDocsHtml(openApiPath);
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, html, 'utf8');
  console.log(`Exported standalone Swagger UI HTML to ${htmlPath}`);
}

if (require.main === module) {
  main();
}
