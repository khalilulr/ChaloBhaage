#!/usr/bin/env node
/**
 * Non-destructive PostgreSQL backup script for all 11 ChaloBhaage service databases.
 *
 * Usage:
 *   node scripts/db-backup.mjs --container <pg_container> [--user <pg_user>] [--out ./backups/manual]
 *   node scripts/db-backup.mjs --compose-file docker-compose.prod.yml --env-file .env.prod [--out ./backups/prod]
 */

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SERVICE_DATABASES = [
  { role: 'identity', db: 'identity_db' },
  { role: 'activity', db: 'activity_db' },
  { role: 'verification', db: 'verification_db' },
  { role: 'wallet', db: 'wallet_db' },
  { role: 'progression', db: 'progression_db' },
  { role: 'room', db: 'room_db' },
  { role: 'share', db: 'share_db' },
  { role: 'subscription', db: 'subscription_db' },
  { role: 'config', db: 'config_db' },
  { role: 'notification', db: 'notification_db' },
  { role: 'admin', db: 'admin_db' },
];

function parseEnvFile(filePath) {
  const out = {};
  if (!filePath || !fs.existsSync(filePath)) return out;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function resolveContainer(args) {
  if (typeof args.container === 'string' && args.container.trim()) {
    return args.container.trim();
  }
  const composeArgs = ['compose'];
  if (typeof args['compose-file'] === 'string') {
    composeArgs.push('-f', args['compose-file']);
  }
  if (typeof args['env-file'] === 'string') {
    composeArgs.push('--env-file', args['env-file']);
  }
  if (typeof args.project === 'string') {
    composeArgs.push('-p', args.project);
  }
  composeArgs.push('ps', '-q', 'postgres');
  const containerId = execFileSync('docker', composeArgs, { encoding: 'utf8' }).trim();
  if (!containerId) {
    throw new Error('Could not find running postgres container. Pass --container <name>.');
  }
  return containerId;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  const envFromFile = parseEnvFile(typeof args['env-file'] === 'string' ? args['env-file'] : '');
  const pgUser =
    (typeof args.user === 'string' ? args.user : '') ||
    envFromFile.POSTGRES_USER ||
    process.env.POSTGRES_USER ||
    'postgres';

  const container = resolveContainer(args);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(
    typeof args.out === 'string' ? args.out : path.join('backups', `pg-${stamp}`),
  );
  fs.mkdirSync(outDir, { recursive: true });

  const requestedDbs =
    typeof args.dbs === 'string'
      ? new Set(
          args.dbs
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : null;

  const targets = SERVICE_DATABASES.filter((entry) =>
    requestedDbs ? requestedDbs.has(entry.db) : true,
  );
  if (targets.length === 0) {
    throw new Error('No matching databases selected for backup.');
  }

  const pgVersion = execFileSync(
    'docker',
    ['exec', container, 'psql', '-U', pgUser, '-d', 'postgres', '-tAc', 'SHOW server_version;'],
    { encoding: 'utf8' },
  ).trim();

  const files = [];
  for (const { db, role } of targets) {
    const dumpName = `${db}.dump`;
    const dumpPath = path.join(outDir, dumpName);
    const res = spawnSync(
      'docker',
      ['exec', container, 'pg_dump', '-U', pgUser, '-d', db, '--format=custom', '--no-owner', '--no-acl'],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    if (res.status !== 0) {
      throw new Error(`pg_dump failed for ${db}: ${res.stderr?.toString('utf8') ?? 'unknown error'}`);
    }
    fs.writeFileSync(dumpPath, res.stdout);

    const tableCountRaw = execFileSync(
      'docker',
      [
        'exec',
        container,
        'psql',
        '-U',
        pgUser,
        '-d',
        db,
        '-tAc',
        "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';",
      ],
      { encoding: 'utf8' },
    ).trim();

    const stats = fs.statSync(dumpPath);
    files.push({
      db,
      role,
      file: dumpName,
      bytes: stats.size,
      public_tables: Number(tableCountRaw),
      sha256: sha256File(dumpPath),
    });
    console.log(`[db-backup] ${db} -> ${dumpName} (${stats.size} bytes, ${tableCountRaw} tables)`);
  }

  const manifest = {
    version: 1,
    created_at: new Date().toISOString(),
    postgres_version: pgVersion,
    files,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[db-backup] Backup complete: ${outDir}`);
}

run();
