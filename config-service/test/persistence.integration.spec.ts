import * as fs from 'fs';
import * as path from 'path';
import Ajv, { ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { AppException } from '../src/common/errors/app.exception';
import { ErrorCode } from '../src/common/errors/error-codes';
import { ConfigSnapshot } from '../src/domain/config-snapshot.types';
import { generateDefaultSnapshot } from '../src/domain/default-snapshot';
import { ActorContext } from '../src/modules/config/config.types';
import { ConfigPersistenceTestEnv, startPostgresTestEnv } from './helpers/postgres-test-env';

jest.setTimeout(120_000);

describe('Config Service Persistence & Lifecycle (Testcontainers Postgres)', () => {
  let env: ConfigPersistenceTestEnv;
  let validateOutboxContract: ValidateFunction;

  const adminActor: ActorContext = { id: 'adm_1', role: 'config_admin' };
  const secondAdmin: ActorContext = { id: 'adm_2', role: 'super_admin' };

  beforeAll(async () => {
    const rootContractPath = path.resolve(__dirname, '../../contracts/config.published.v1.json');
    const localContractPath = path.resolve(__dirname, '../contracts/config.published.v1.json');
    const rootRaw = fs.readFileSync(rootContractPath, 'utf-8');
    const localRaw = fs.readFileSync(localContractPath, 'utf-8');
    expect(localRaw).toBe(rootRaw);

    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    validateOutboxContract = ajv.compile(JSON.parse(rootRaw) as Record<string, unknown>);

    env = await startPostgresTestEnv();
  });

  afterAll(async () => {
    if (env) {
      await env.stop();
    }
  });

  beforeEach(async () => {
    await env.prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "config_versions", "config_drafts", "audit_log", "outbox", "processed_events" RESTART IDENTITY CASCADE',
    );
  });

  function assertValidOutboxPayload(payload: unknown, expectedVersion: number): void {
    const ok = validateOutboxContract(payload);
    if (!ok) {
      throw new Error(
        `Contract validation failed: ${JSON.stringify(validateOutboxContract.errors)}`,
      );
    }
    const envelope = payload as { payload: Record<string, unknown> };
    expect(Object.keys(envelope.payload).sort()).toEqual(['effective_at', 'version']);
    expect(envelope.payload.version).toBe(expectedVersion);
  }

  it('seed runs once even when invoked repeatedly or concurrently', async () => {
    const [first, second] = await Promise.all([
      env.lifecycleService.seedIfEmpty(),
      env.lifecycleService.seedIfEmpty(),
    ]);
    const third = await env.lifecycleService.seedIfEmpty();

    const created = [first, second, third].filter((v) => v !== null);
    expect(created).toHaveLength(1);
    expect(created[0]?.version).toBe(1);

    const versions = await env.prisma.configVersion.findMany();
    expect(versions).toHaveLength(1);
    expect(versions[0].version).toBe(1);
    expect(versions[0].announced_at).not.toBeNull();

    const audits = await env.prisma.auditLog.findMany({ where: { action: 'config.seed' } });
    expect(audits).toHaveLength(1);
    expect(audits[0].before).toBeNull();
    expect(audits[0].after).not.toBeNull();

    const outboxRows = await env.prisma.outbox.findMany();
    expect(outboxRows).toHaveLength(1);
    assertValidOutboxPayload(outboxRows[0].payload, 1);
  });

  it('publish merges drafts, creates versions in order, clears drafts, and writes audit + outbox', async () => {
    await env.lifecycleService.seedIfEmpty();

    const updatedShop = [
      { id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 175 },
      { id: 'route_amber', type: 'route_color', name: 'Amber', price: 60 },
      { id: 'streak_freeze', type: 'streak_freeze', name: 'Streak freeze', price: 100 },
    ];
    await env.lifecycleService.upsertDraftSection('shop_items', updatedShop, adminActor);

    const v2 = await env.lifecycleService.publish(
      { summary: 'Raise Dusk theme price' },
      adminActor,
      'tr_pub_2',
    );
    expect(v2.version).toBe(2);
    expect(v2.announced_at).not.toBeNull();
    expect((v2.snapshot as unknown as ConfigSnapshot).shop_items[0].price).toBe(175);

    const remainingDrafts = await env.prisma.configDraft.findMany();
    expect(remainingDrafts).toHaveLength(0);

    const updatedBadges = [
      { id: 'first_run', name: 'First Stride', rule: { type: 'runs_count_gte', value: 1 } },
    ];
    await env.lifecycleService.upsertDraftSection('badges', updatedBadges, secondAdmin);
    const v3 = await env.lifecycleService.publish({ summary: 'Simplify badges' }, secondAdmin);
    expect(v3.version).toBe(3);

    const versions = await env.lifecycleService.listVersions();
    expect(versions.map((v) => v.version)).toEqual([3, 2, 1]);

    const outboxRows = await env.prisma.outbox.findMany({ orderBy: { created_at: 'asc' } });
    expect(outboxRows).toHaveLength(3);
    assertValidOutboxPayload(outboxRows[1].payload, 2);
    assertValidOutboxPayload(outboxRows[2].payload, 3);
  });

  it('refuses invalid publish with full error list and creates no version', async () => {
    await env.lifecycleService.seedIfEmpty();

    const defaults = generateDefaultSnapshot();
    const invalidCrossSectionSettings = {
      ...defaults.settings,
      coin_skip_ceiling: 13, // 14 - 2 = 12 max
      walk_tier_cap: 'nonexistent_tier',
    };

    // Valid as an isolated settings section, invalid when merged against 14 levels & 6 rank_tiers
    await env.lifecycleService.upsertDraftSection(
      'settings',
      invalidCrossSectionSettings,
      adminActor,
    );

    let caught: unknown;
    try {
      await env.lifecycleService.publish({ summary: 'Should fail validation' }, adminActor);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppException);
    const appErr = caught as AppException;
    expect(appErr.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(appErr.details).not.toBeNull();
    expect(appErr.details?.map((d) => d.rule)).toEqual(
      expect.arrayContaining(['coin_skip_ceiling', 'walk_tier_cap']),
    );

    const versions = await env.prisma.configVersion.findMany();
    expect(versions).toHaveLength(1);

    const publishAudits = await env.prisma.auditLog.findMany({
      where: { action: 'config.publish' },
    });
    expect(publishAudits).toHaveLength(0);
  });

  it('rollback creates a new sequential version with the old snapshot content', async () => {
    const v1 = await env.lifecycleService.seedIfEmpty();
    expect(v1).not.toBeNull();

    const updatedShop = [{ id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 999 }];
    await env.lifecycleService.upsertDraftSection('shop_items', updatedShop, adminActor);
    await env.lifecycleService.publish({ summary: 'Expensive dusk' }, adminActor);

    const v3 = await env.lifecycleService.rollback(
      { version: 1, summary: 'Revert to v1 pricing' },
      secondAdmin,
      'tr_rb_3',
    );
    expect(v3.version).toBe(3);
    expect(v3.snapshot).toEqual(v1?.snapshot);
    expect(v3.announced_at).not.toBeNull();

    const rbAudit = await env.prisma.auditLog.findFirst({ where: { action: 'config.rollback' } });
    expect(rbAudit).not.toBeNull();
    expect((rbAudit?.before as { version: number }).version).toBe(2);
    expect((rbAudit?.after as { version: number; rolled_back_to: number }).version).toBe(3);
    expect((rbAudit?.after as { rolled_back_to: number }).rolled_back_to).toBe(1);

    const outboxRows = await env.prisma.outbox.findMany({ orderBy: { created_at: 'asc' } });
    expect(outboxRows).toHaveLength(3);
    assertValidOutboxPayload(outboxRows[2].payload, 3);
  });

  it('writes audit rows with before and after on every write', async () => {
    await env.lifecycleService.seedIfEmpty();

    const firstShop = [{ id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 160 }];
    const secondShop = [{ id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 180 }];

    await env.lifecycleService.upsertDraftSection('shop_items', firstShop, adminActor);
    await env.lifecycleService.upsertDraftSection('shop_items', secondShop, secondAdmin);
    await env.lifecycleService.publish({ summary: 'Publish updated shop' }, adminActor);

    const audits = await env.prisma.auditLog.findMany({ orderBy: [{ at: 'asc' }, { id: 'asc' }] });
    expect(audits.map((a) => a.action)).toEqual([
      'config.seed',
      'draft.update',
      'draft.update',
      'config.publish',
    ]);

    expect(audits[1].before).toBeNull();
    expect(audits[1].after).toEqual(firstShop);
    expect(audits[2].before).toEqual(firstShop);
    expect(audits[2].after).toEqual(secondShop);
    expect((audits[3].before as { version: number }).version).toBe(1);
    expect((audits[3].after as { version: number }).version).toBe(2);
  });

  it('scheduled announce happens exactly once and never before effective_at', async () => {
    await env.lifecycleService.seedIfEmpty(new Date('2026-12-01T00:00:00.000Z'));

    const futureEffectiveAt = new Date('2026-12-10T12:00:00.000Z');
    const publishTime = new Date('2026-12-09T12:00:00.000Z');

    const v2 = await env.lifecycleService.publish(
      { summary: 'Scheduled future release', effective_at: futureEffectiveAt },
      adminActor,
      undefined,
      publishTime,
    );
    expect(v2.version).toBe(2);
    expect(v2.announced_at).toBeNull();

    // Outbox still only has seed v1
    expect(await env.prisma.outbox.count()).toBe(1);

    // Before effective_at -> 0 announced
    const beforeCount = await env.announceScheduler.runOnce(new Date('2026-12-10T11:59:59.000Z'));
    expect(beforeCount).toBe(0);
    expect(await env.prisma.outbox.count()).toBe(1);

    // At effective_at -> 1 announced
    const dueTime = new Date('2026-12-10T12:00:00.000Z');
    const dueCount = await env.announceScheduler.runOnce(dueTime);
    expect(dueCount).toBe(1);

    const updatedV2 = await env.prisma.configVersion.findUnique({ where: { version: 2 } });
    expect(updatedV2?.announced_at).toEqual(dueTime);

    // Re-running after announcement -> 0 announced (exactly once)
    const secondCount = await env.announceScheduler.runOnce(new Date('2026-12-10T12:05:00.000Z'));
    expect(secondCount).toBe(0);

    const outboxRows = await env.prisma.outbox.findMany({ orderBy: { created_at: 'asc' } });
    expect(outboxRows).toHaveLength(2);
    assertValidOutboxPayload(outboxRows[1].payload, 2);

    const announceAudit = await env.prisma.auditLog.findFirst({
      where: { action: 'config.announce' },
    });
    expect(announceAudit).not.toBeNull();
    expect(announceAudit?.before).toEqual({ announced_at: null });
  });

  it('concurrent publishes produce distinct sequential versions under advisory lock', async () => {
    await env.lifecycleService.seedIfEmpty();

    const results = await Promise.all([
      env.lifecycleService.publish({ summary: 'Concurrent A' }, adminActor),
      env.lifecycleService.publish({ summary: 'Concurrent B' }, secondAdmin),
      env.lifecycleService.publish({ summary: 'Concurrent C' }, adminActor),
    ]);

    const publishedVersions = results.map((r) => r.version).sort((a, b) => a - b);
    expect(publishedVersions).toEqual([2, 3, 4]);

    const dbVersions = await env.prisma.configVersion.findMany({ orderBy: { version: 'asc' } });
    expect(dbVersions.map((v) => v.version)).toEqual([1, 2, 3, 4]);

    // Verify FOR UPDATE SKIP LOCKED outbox query works cleanly on Postgres 16
    const fetched = await env.txHelper.runInTransaction((tx) =>
      env.outboxRepo.fetchUnpublished(10, tx),
    );
    expect(fetched).toHaveLength(4);
    for (const row of fetched) {
      const envPayload = row.payload as { payload: { version: number } };
      assertValidOutboxPayload(row.payload, envPayload.payload.version);
    }
  });
});
