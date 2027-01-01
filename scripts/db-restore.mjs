#!/usr/bin/env node
/**
 * PostgreSQL restore script for ChaloBhaage backups produced by scripts/db-backup.mjs.
 *
 * Safety:
 *   - Verifies manifest.json and SHA-256 checksums before modifying the target.
 *   - Requires explicit --confirm-restore flag.
 *
 * Usage:
 *   node scripts/db-restore.mjs --backup ./backups/pg-... --container <target_pg_container> --user postgres --confirm-restore
 */

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function psqlExec(container, pgUser, db, sql) {
  const res = spawnSync(
    'docker',
    ['exec', '-i', container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', pgUser, '-d', db],
    { input: sql, encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Error(`psql failed on ${db}: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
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

function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args['confirm-restore'] !== true) {
    throw new Error(
      'Refusing to restore without explicit --confirm-restore flag.',
    );
  }

  if (typeof args.backup !== 'string' || !args.backup.trim()) {
    throw new Error('Missing required --backup <directory> argument.');
  }

  const backupDir = path.resolve(args.backup);
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${backupDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Invalid backup manifest: files array is empty.');
  }

  for (const entry of manifest.files) {
    const filePath = path.join(backupDir, entry.file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing dump file listed in manifest: ${entry.file}`);
    }
    const actualSha = sha256File(filePath);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `Checksum mismatch for ${entry.file}: expected ${entry.sha256}, got ${actualSha}`,
      );
    }
  }
  console.log(`[db-restore] Verified ${manifest.files.length} dump checksums in ${backupDir}`);

  const envFromFile = parseEnvFile(typeof args['env-file'] === 'string' ? args['env-file'] : '');
  const pgUser =
    (typeof args.user === 'string' ? args.user : '') ||
    envFromFile.POSTGRES_USER ||
    process.env.POSTGRES_USER ||
    'postgres';
  const container = resolveContainer(args);

  for (const entry of manifest.files) {
    const role = String(entry.role).replace(/[^a-zA-Z0-9_]/g, '');
    const db = String(entry.db).replace(/[^a-zA-Z0-9_]/g, '');

    psqlExec(
      container,
      pgUser,
      'postgres',
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
           CREATE ROLE ${role} WITH LOGIN;
         END IF;
       END $$;`,
    );

    const dbExists = execFileSync(
      'docker',
      [
        'exec',
        container,
        'psql',
        '-U',
        pgUser,
        '-d',
        'postgres',
        '-tAc',
        `SELECT 1 FROM pg_database WHERE datname = '${db}';`,
      ],
      { encoding: 'utf8' },
    ).trim();

    if (dbExists !== '1') {
      psqlExec(container, pgUser, 'postgres', `CREATE DATABASE ${db} OWNER ${role};`);
    }

    const dumpBytes = fs.readFileSync(path.join(backupDir, entry.file));
    const restoreRes = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        container,
        'pg_restore',
        '-U',
        pgUser,
        '-d',
        db,
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-acl',
      ],
      { input: dumpBytes, maxBuffer: 256 * 1024 * 1024 },
    );
    if (restoreRes.status !== 0) {
      throw new Error(
        `pg_restore failed for ${db}: ${restoreRes.stderr?.toString('utf8') ?? 'unknown error'}`,
      );
    }

    psqlExec(
      container,
      pgUser,
      db,
      `GRANT ALL PRIVILEGES ON SCHEMA public TO ${role};
       GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO ${role};
       GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO ${role};`,
    );

    const restoredTablesRaw = execFileSync(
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
    const restoredTables = Number(restoredTablesRaw);
    if (restoredTables !== Number(entry.public_tables)) {
      throw new Error(
        `Table count mismatch after restoring ${db}: expected ${entry.public_tables}, got ${restoredTables}`,
      );
    }
    console.log(`[db-restore] ${db} restored & verified (${restoredTables} public tables)`);
  }

  console.log('[db-restore] All databases restored and verified successfully.');
}

run();
