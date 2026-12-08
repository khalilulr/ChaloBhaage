import * as fs from 'node:fs';
import * as path from 'node:path';

interface JsonSchemaObject {
  $schema?: string;
  required?: unknown;
  additionalProperties?: unknown;
  properties?: Record<string, JsonSchemaObject>;
  const?: unknown;
}

interface ServiceCheckResult {
  service: string;
  checked: number;
  differences: string[];
}

const SCRIPT_DIR = process.argv[1]
  ? path.dirname(path.resolve(process.argv[1]))
  : path.resolve(process.cwd(), 'scripts');
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const ROOT_CONTRACTS_DIR = path.join(REPO_ROOT, 'contracts');
const REQUIRED_ENVELOPE_FIELDS = [
  'event_id',
  'type',
  'version',
  'occurred_at',
  'producer',
  'trace_id',
  'payload',
];

function validateRootSchemas(): string[] {
  const errors: string[] = [];
  if (!fs.existsSync(ROOT_CONTRACTS_DIR)) {
    return [`Missing root contracts directory: ${ROOT_CONTRACTS_DIR}`];
  }

  const files = fs
    .readdirSync(ROOT_CONTRACTS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  if (files.length === 0) {
    return ['No *.json schema files found in root contracts/'];
  }

  for (const file of files) {
    const filePath = path.join(ROOT_CONTRACTS_DIR, file);
    let parsed: JsonSchemaObject;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as JsonSchemaObject;
    } catch (err) {
      errors.push(`${file}: invalid JSON (${(err as Error).message})`);
      continue;
    }

    if (parsed.$schema !== 'http://json-schema.org/draft-07/schema#') {
      errors.push(`${file}: expected draft-07 $schema`);
    }
    if (parsed.additionalProperties !== true) {
      errors.push(`${file}: envelope must set additionalProperties: true`);
    }
    const req = Array.isArray(parsed.required) ? parsed.required : [];
    for (const field of REQUIRED_ENVELOPE_FIELDS) {
      if (!req.includes(field)) {
        errors.push(`${file}: envelope missing required field "${field}"`);
      }
    }
    const payload = parsed.properties?.payload;
    if (!payload || payload.additionalProperties !== true) {
      errors.push(`${file}: payload must set additionalProperties: true`);
    }
  }

  return errors;
}

function summarizeJsonDiff(rootRaw: Buffer, serviceRaw: Buffer): string {
  let rootObj: JsonSchemaObject;
  let serviceObj: JsonSchemaObject;
  try {
    rootObj = JSON.parse(rootRaw.toString('utf8')) as JsonSchemaObject;
    serviceObj = JSON.parse(serviceRaw.toString('utf8')) as JsonSchemaObject;
  } catch {
    return 'invalid JSON or non-UTF8 difference';
  }

  const notes: string[] = [];
  const rootEnvReq = new Set(Array.isArray(rootObj.required) ? (rootObj.required as string[]) : []);
  const svcEnvReq = new Set(Array.isArray(serviceObj.required) ? (serviceObj.required as string[]) : []);
  const missingEnvReq = [...rootEnvReq].filter((f) => !svcEnvReq.has(f));
  if (missingEnvReq.length > 0) {
    notes.push(`envelope missing required [${missingEnvReq.join(', ')}]`);
  }
  if (serviceObj.additionalProperties !== rootObj.additionalProperties) {
    notes.push(`envelope additionalProperties=${String(serviceObj.additionalProperties)}`);
  }

  const rootPayload = rootObj.properties?.payload;
  const svcPayload = serviceObj.properties?.payload;
  if (rootPayload && svcPayload) {
    if (svcPayload.additionalProperties !== rootPayload.additionalProperties) {
      notes.push(`payload additionalProperties=${String(svcPayload.additionalProperties)}`);
    }
    const rootPReq = new Set(Array.isArray(rootPayload.required) ? (rootPayload.required as string[]) : []);
    const svcPReq = new Set(Array.isArray(svcPayload.required) ? (svcPayload.required as string[]) : []);
    const missingPReq = [...rootPReq].filter((f) => !svcPReq.has(f));
    const extraPReq = [...svcPReq].filter((f) => !rootPReq.has(f));
    if (missingPReq.length > 0) {
      notes.push(`payload missing required [${missingPReq.join(', ')}]`);
    }
    if (extraPReq.length > 0) {
      notes.push(`payload extra required [${extraPReq.join(', ')}]`);
    }

    const rootProps = rootPayload.properties ?? {};
    const svcProps = svcPayload.properties ?? {};
    const missingProps = Object.keys(rootProps).filter((k) => !(k in svcProps));
    const extraProps = Object.keys(svcProps).filter((k) => !(k in rootProps));
    if (missingProps.length > 0) {
      notes.push(`payload missing properties [${missingProps.join(', ')}]`);
    }
    if (extraProps.length > 0) {
      notes.push(`payload extra properties [${extraProps.join(', ')}]`);
    }
    const changedProps = Object.keys(rootProps).filter(
      (k) => k in svcProps && JSON.stringify(rootProps[k]) !== JSON.stringify(svcProps[k]),
    );
    if (changedProps.length > 0) {
      notes.push(`payload property schema differs [${changedProps.join(', ')}]`);
    }
  }

  if (notes.length === 0) {
    if (rootRaw.toString('utf8').replace(/\r\n/g, '\n') === serviceRaw.toString('utf8').replace(/\r\n/g, '\n')) {
      return 'CRLF vs LF line-ending difference';
    }
    return 'formatting or metadata difference (title/description/producer/formatting)';
  }
  return notes.join('; ');
}

function findServiceDirs(): string[] {
  const entries = fs.readdirSync(REPO_ROOT, { withFileTypes: true });
  return entries
    .filter((entry) => {
      if (!entry.isDirectory()) return false;
      if (entry.name.startsWith('.') || entry.name === 'contracts' || entry.name === 'scripts' || entry.name === 'node_modules') {
        return false;
      }
      return fs.existsSync(path.join(REPO_ROOT, entry.name, 'contracts'));
    })
    .map((entry) => entry.name)
    .sort();
}

function checkService(service: string): ServiceCheckResult {
  const serviceContractsDir = path.join(REPO_ROOT, service, 'contracts');
  const files = fs
    .readdirSync(serviceContractsDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const differences: string[] = [];

  for (const file of files) {
    const rootPath = path.join(ROOT_CONTRACTS_DIR, file);
    const servicePath = path.join(serviceContractsDir, file);

    if (!fs.existsSync(rootPath)) {
      differences.push(`${service}/contracts/${file}: missing from root contracts/`);
      continue;
    }

    const rootBytes = fs.readFileSync(rootPath);
    const serviceBytes = fs.readFileSync(servicePath);

    if (Buffer.compare(rootBytes, serviceBytes) !== 0) {
      const summary = summarizeJsonDiff(rootBytes, serviceBytes);
      differences.push(`${service}/contracts/${file}: differs from root (${summary})`);
    }
  }

  return {
    service,
    checked: files.length,
    differences,
  };
}

function main(): void {
  const rootErrors = validateRootSchemas();
  if (rootErrors.length > 0) {
    console.error('Root contracts validation failed:');
    for (const err of rootErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const services = findServiceDirs();
  let totalChecked = 0;
  let totalDifferences = 0;

  for (const service of services) {
    const result = checkService(service);
    totalChecked += result.checked;
    totalDifferences += result.differences.length;

    if (result.differences.length === 0) {
      console.log(`[OK] ${service}: ${result.checked} contract(s) byte-identical to root`);
    } else {
      console.error(`[DIFF] ${service}: ${result.differences.length}/${result.checked} contract(s) differ:`);
      for (const diff of result.differences) {
        console.error(`  - ${diff}`);
      }
    }
  }

  console.log(`Checked ${totalChecked} service contract(s) across ${services.length} service(s); found ${totalDifferences} difference(s).`);

  if (totalDifferences > 0) {
    process.exit(1);
  }
}

main();
