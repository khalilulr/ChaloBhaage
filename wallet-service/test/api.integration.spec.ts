if (process.platform === 'win32' && !process.env.TESTCONTAINERS_RYUK_DISABLED) {
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
}

import { execFileSync } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import * as jose from 'jose';
import * as request from 'supertest';
import { configureApp } from '../src/app.setup';
import { ErrorCode } from '../src/common/errors/error-codes';
import { MS_PER_DAY } from '../src/domain';
import { HoldsService } from '../src/modules/holds/holds.service';
import { WalletJobsService } from '../src/modules/jobs/wallet-jobs.service';
import { LedgerService } from '../src/modules/ledger/ledger.service';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(120_000);

describe('Wallet HTTP API & Jobs Integration (PostgreSQL)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let jwksServer: http.Server;
  let app: INestApplication;
  let prisma: PrismaService;
  let ledgerService: LedgerService;
  let holdsService: HoldsService;
  let jobsService: WalletJobsService;
  let privateKey: jose.KeyLike;

  const originalEnv = { ...process.env };
  const internalToken = 'api-integration-internal-token-12345';

  async function signJwt(sub: string, subType: 'guest' | 'user', premium = false): Promise<string> {
    return new jose.SignJWT({ sub_type: subType, premium })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    const keyPair = await jose.generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const jwksJson = JSON.stringify({
      keys: [{ ...jwk, kid: 'test-key-1', use: 'sig', alg: 'RS256' }],
    });

    jwksServer = http.createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(jwksJson);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const addr = jwksServer.address() as { port: number };
    const jwksUrl = `http://127.0.0.1:${addr.port}/.well-known/jwks.json`;

    pgContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
    const baseUri = pgContainer.getConnectionUri();
    const dbUrl = `${baseUri}${baseUri.includes('?') ? '&' : '?'}pool_timeout=30`;

    const serviceRoot = path.resolve(__dirname, '..');
    const prismaCli = path.join(serviceRoot, 'node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: serviceRoot,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    process.env.NODE_ENV = 'test';
    process.env.DISABLE_RABBITMQ = 'true';
    process.env.DATABASE_URL = dbUrl;
    process.env.DB_POOL_MAX = '25';
    process.env.RABBITMQ_URL = 'amqp://guest:guest@localhost:5672';
    process.env.IDENTITY_JWKS_URL = jwksUrl;
    process.env.INTERNAL_API_TOKEN = internalToken;
    process.env.COIN_CONFIG_PATH = path.resolve(serviceRoot, 'config/coin-config.json');
    process.env.SHOP_CONFIG_PATH = path.resolve(serviceRoot, 'config/shop-config.json');
    process.env.ADJUST_SUPPORT_MAX = '500';
    process.env.HOLD_EXPIRY_DAYS = '45';

    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();

    prisma = app.get(PrismaService);
    ledgerService = app.get(LedgerService);
    holdsService = app.get(HoldsService);
    jobsService = app.get(WalletJobsService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
    await pgContainer?.stop();
    process.env = originalEnv;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE "consumable_usages", "user_equipped", "shop_item_audit_logs", "ledger_status_history", "purchases", "ledger", "balances", "holds", "pace_baselines", "owner_tiers", "outbox", "processed_events", "wallet_aliases", "reconciliation_runs" RESTART IDENTITY CASCADE`,
    );
    await prisma.shopItem.deleteMany({
      where: { id: { notIn: ['theme_dusk', 'route_amber', 'streak_freeze'] } },
    });
    await prisma.shopItem.updateMany({
      where: { id: { in: ['theme_dusk', 'route_amber', 'streak_freeze'] } },
      data: { is_active: true, is_pro_only: false, available_from: null, available_to: null },
    });
  });

  it('public wallet & ledger endpoints enforce JWT, IDOR isolation, keyset pagination, cursor tampering, and no meta', async () => {
    const server = app.getHttpServer();
    await request(server).get('/v1/wallet').expect(401);
    await request(server).post('/v1/wallet/credit').expect(404);

    const tokenA = await signJwt('u_alice', 'user');
    const tokenB = await signJwt('u_bob', 'user');
    const tokenGuest = await signJwt('g_charlie', 'guest');

    await ledgerService.credit({
      owner_id: 'u_alice',
      owner_type: 'user',
      amount: 100,
      reason: 'level_clear',
      ref_id: 'level:1',
      idempotency_key: 'a-1',
      meta: { secret_internal_note: 'hidden' },
    });
    await new Promise((r) => setTimeout(r, 15));
    await ledgerService.credit({
      owner_id: 'u_alice',
      owner_type: 'user',
      amount: 50,
      reason: 'run_verified',
      ref_id: 'act_1',
      idempotency_key: 'a-2',
    });
    await holdsService.handleActivityFlagged({
      activity_id: 'act_held_alice',
      owner_id: 'u_alice',
      owner_type: 'user',
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
    });
    await ledgerService.credit({
      owner_id: 'u_bob',
      owner_type: 'user',
      amount: 999,
      reason: 'adjustment',
      idempotency_key: 'b-1',
      meta: { note: 'bobs secret' },
    });

    // Alice sees only Alice's wallet (IDOR: cannot see Bob's)
    const aliceWallet = await request(server)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(aliceWallet.body.data.balance).toBe(150);
    expect(aliceWallet.body.data.available).toBe(150);
    expect(aliceWallet.body.data.held).toBe(40);
    expect(aliceWallet.body.data.currency).toBe('coins');
    expect(typeof aliceWallet.body.data.held_explanation).toBe('string');
    expect(aliceWallet.body.data.recent).toHaveLength(3);
    expect(aliceWallet.body.data.recent[0]).toMatchObject({
      ref_id: 'act_held_alice',
      status: 'held',
      type: 'run_reward',
      badge_label: 'Held',
    });
    expect(aliceWallet.body.data.recent[0]).not.toHaveProperty('meta');

    // Bob sees only Bob's wallet
    const bobWallet = await request(server)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(bobWallet.body.data.balance).toBe(999);
    expect(bobWallet.body.data.available).toBe(999);
    expect(bobWallet.body.data.held).toBe(0);

    // Guest can read own empty wallet
    const guestWallet = await request(server)
      .get('/v1/wallet')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(200);
    expect(guestWallet.body.data).toMatchObject({
      balance: 0,
      available: 0,
      held: 0,
      currency: 'coins',
      recent: [],
    });

    // IDOR / extra param rejected
    await request(server)
      .get('/v1/wallet/ledger?owner_id=u_bob')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(422);

    // Keyset pagination limit 1..100
    await request(server)
      .get('/v1/wallet/ledger?limit=0')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(422);
    await request(server)
      .get('/v1/wallet/ledger?limit=101')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(422);

    const page1 = await request(server)
      .get('/v1/wallet/ledger?limit=1')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(page1.body.data.items).toHaveLength(1);
    expect(page1.body.data.items[0].ref_id).toBe('act_held_alice');
    expect(page1.body.data.items[0].status).toBe('held');
    expect(page1.body.data.items[0]).not.toHaveProperty('meta');
    expect(page1.body.data.next_cursor).toBeTruthy();

    const page2 = await request(server)
      .get(`/v1/wallet/ledger?limit=1&cursor=${encodeURIComponent(page1.body.data.next_cursor)}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(page2.body.data.items).toHaveLength(1);
    expect(page2.body.data.items[0].ref_id).toBe('act_1');

    const page3 = await request(server)
      .get(`/v1/wallet/ledger?limit=1&cursor=${encodeURIComponent(page2.body.data.next_cursor)}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(page3.body.data.items).toHaveLength(1);
    expect(page3.body.data.items[0].ref_id).toBe('level:1');
    expect(page3.body.data.next_cursor).toBeNull();

    // Tampered cursor -> 422
    await request(server)
      .get('/v1/wallet/ledger?cursor=tampered.cursor')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(422);
  });

  it('shop endpoints enforce guest refusal, all error codes, and 50 concurrent identical purchase idempotency', async () => {
    const server = app.getHttpServer();
    const tokenUser = await signJwt('u_shop', 'user');
    const tokenGuest = await signJwt('g_shop', 'guest');

    // Items accessible to guests and users
    const itemsRes = await request(server)
      .get('/v1/shop/items')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(200);
    expect(itemsRes.body.data.items).toHaveLength(3);

    // Guest refused on owned & purchase
    const ownedGuest = await request(server)
      .get('/v1/shop/owned')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(403);
    expect(ownedGuest.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    const buyGuest = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .set('Idempotency-Key', 'guest-try')
      .send({ item_id: 'route_amber' })
      .expect(403);
    expect(buyGuest.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    // Missing Idempotency-Key -> 422
    const noKey = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenUser}`)
      .send({ item_id: 'route_amber' })
      .expect(422);
    expect(noKey.body.error.code).toBe(ErrorCode.IDEMPOTENCY_KEY_REQUIRED);

    // Unknown item -> 404 ITEM_NOT_FOUND
    const notFound = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenUser}`)
      .set('Idempotency-Key', 'buy-404')
      .send({ item_id: 'unknown_item' })
      .expect(404);
    expect(notFound.body.error.code).toBe(ErrorCode.ITEM_NOT_FOUND);

    // Insufficient coins -> 402 INSUFFICIENT_COINS
    const poor = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenUser}`)
      .set('Idempotency-Key', 'buy-402')
      .send({ item_id: 'route_amber' })
      .expect(402);
    expect(poor.body.error.code).toBe(ErrorCode.INSUFFICIENT_COINS);

    // Seed 500 coins and run 50 concurrent identical purchases -> 1 purchase
    await ledgerService.credit({
      owner_id: 'u_shop',
      owner_type: 'user',
      amount: 500,
      reason: 'adjustment',
      idempotency_key: 'seed-u-shop',
    });

    const concurrentPurchases = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(server)
          .post('/v1/shop/purchase')
          .set('Authorization', `Bearer ${tokenUser}`)
          .set('Idempotency-Key', 'buy-conc-50')
          .send({ item_id: 'route_amber' }),
      ),
    );
    for (const res of concurrentPurchases) {
      expect(res.status).toBe(200);
    }
    const purchaseIds = new Set(concurrentPurchases.map((r) => r.body.data.purchase_id));
    expect(purchaseIds.size).toBe(1);
    expect(await prisma.purchase.count({ where: { owner_id: 'u_shop' } })).toBe(1);
    expect(await ledgerService.getBalance('u_shop')).toBe(440);

    // Same key with different item -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenUser}`)
      .set('Idempotency-Key', 'buy-conc-50')
      .send({ item_id: 'theme_dusk' })
      .expect(409);
    expect(conflict.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);

    // Different key for already-owned cosmetic -> 409 ALREADY_OWNED
    const alreadyOwned = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenUser}`)
      .set('Idempotency-Key', 'buy-dup-cosmetic')
      .send({ item_id: 'route_amber' })
      .expect(409);
    expect(alreadyOwned.body.error.code).toBe(ErrorCode.ALREADY_OWNED);

    // Owned list returns purchased cosmetic
    const ownedRes = await request(server)
      .get('/v1/shop/owned')
      .set('Authorization', `Bearer ${tokenUser}`)
      .expect(200);
    expect(ownedRes.body.data.items).toHaveLength(1);
    expect(ownedRes.body.data.items[0].item_id).toBe('route_amber');
  });

  it('internal endpoints enforce X-Internal-Token, level_skip-only debit, once-only refund, and matching estimate', async () => {
    const server = app.getHttpServer();

    await request(server)
      .post('/internal/debit')
      .send({ owner_id: 'u_int', owner_type: 'user', amount: 10, reason: 'level_skip' })
      .expect(401);
    await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', 'wrong-token')
      .send({ owner_id: 'u_int', owner_type: 'user', amount: 10, reason: 'level_skip' })
      .expect(401);

    // Guest refused
    const guestDebit = await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-g-1')
      .send({ owner_id: 'g_int', owner_type: 'guest', amount: 10, reason: 'level_skip' })
      .expect(403);
    expect(guestDebit.body.error.code).toBe(ErrorCode.ACCOUNT_REQUIRED);

    // Non-level_skip reason rejected
    await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-bad-reason')
      .send({ owner_id: 'u_int', owner_type: 'user', amount: 10, reason: 'shop_purchase' })
      .expect(422);

    // Insufficient coins -> 409 INSUFFICIENT_COINS
    const noFunds = await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-409')
      .send({
        owner_id: 'u_int',
        owner_type: 'user',
        amount: 50,
        reason: 'level_skip',
        ref_id: 'skip_1',
      })
      .expect(409);
    expect(noFunds.body.error.code).toBe(ErrorCode.INSUFFICIENT_COINS);

    await ledgerService.credit({
      owner_id: 'u_int',
      owner_type: 'user',
      amount: 100,
      reason: 'adjustment',
      idempotency_key: 'seed-u-int',
    });

    const deb1 = await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-deb-1')
      .send({
        owner_id: 'u_int',
        owner_type: 'user',
        amount: 40,
        reason: 'level_skip',
        ref_id: 'skip_1',
      })
      .expect(200);
    expect(deb1.body.data.balance).toBe(60);

    // Replay returns original
    const deb1Replay = await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-deb-1')
      .send({
        owner_id: 'u_int',
        owner_type: 'user',
        amount: 40,
        reason: 'level_skip',
        ref_id: 'skip_1',
      })
      .expect(200);
    expect(deb1Replay.body.data.replayed).toBe(true);
    expect(deb1Replay.body.data.ledger_id).toBe(deb1.body.data.ledger_id);

    // Conflict on different parameters
    const debConflict = await request(server)
      .post('/internal/debit')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-deb-1')
      .send({
        owner_id: 'u_int',
        owner_type: 'user',
        amount: 45,
        reason: 'level_skip',
        ref_id: 'skip_1',
      })
      .expect(409);
    expect(debConflict.body.error.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);

    // Refund once only
    const ref1 = await request(server)
      .post('/internal/refund')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-ref-1')
      .send({ owner_id: 'u_int', owner_type: 'user', ref_id: 'skip_1' })
      .expect(200);
    expect(ref1.body.data.delta).toBe(40);
    expect(ref1.body.data.balance).toBe(100);

    const ref2 = await request(server)
      .post('/internal/refund')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'int-ref-2')
      .send({ owner_id: 'u_int', owner_type: 'user', ref_id: 'skip_1' })
      .expect(409);
    expect(ref2.body.error.code).toBe(ErrorCode.REFUND_NOT_ALLOWED);

    // GET /internal/wallets/:owner_id
    const intWallet = await request(server)
      .get('/internal/wallets/u_int')
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(intWallet.body.data.balance).toBe(100);

    // Estimate writes nothing and matches actual credit issued
    await prisma.ownerTier.create({
      data: { owner_id: 'u_int', type: 'run', tier: 'expert' },
    });
    const estRes = await request(server)
      .post('/internal/estimate')
      .set('X-Internal-Token', internalToken)
      .send({
        owner_id: 'u_int',
        type: 'run',
        distance_m: 5000,
        duration_s: 1500,
        avg_pace_s_per_km: 300,
      })
      .expect(200);
    expect(estRes.body.data.coins).toBe(48);
    expect(await ledgerService.getBalance('u_int')).toBe(100);

    const verifiedRes = await holdsService.handleActivityVerified({
      activity_id: 'a_est_match',
      owner_id: 'u_int',
      owner_type: 'user',
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
    });
    expect(verifiedRes.ledgerResult?.ledger.delta).toBe(estRes.body.data.coins);
  });

  it('admin endpoints enforce token/role matrix, note validation, support cap, balance floor, and reconciliation view', async () => {
    const server = app.getHttpServer();

    await request(server).get('/admin/wallets/u_adm').expect(401);
    await request(server)
      .get('/admin/wallets/u_adm')
      .set('X-Internal-Token', internalToken)
      .expect(403);
    await request(server)
      .get('/admin/wallets/u_adm')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'viewer')
      .expect(403);

    // Note validation (empty -> NOTE_REQUIRED, <5 chars -> VALIDATION_FAILED)
    const emptyNote = await request(server)
      .post('/admin/wallets/u_adm/adjust')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .send({ delta: 50, note: '   ' })
      .expect(422);
    expect(emptyNote.body.error.code).toBe(ErrorCode.NOTE_REQUIRED);

    await request(server)
      .post('/admin/wallets/u_adm/adjust')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .send({ delta: 50, note: 'hi' })
      .expect(422);

    // Support up to 500 allowed; > 500 requires super_admin
    await request(server)
      .post('/admin/wallets/u_adm/adjust')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .send({ delta: 500, note: 'Support tier credit grant' })
      .expect(200);

    const tooLarge = await request(server)
      .post('/admin/wallets/u_adm/adjust')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .send({ delta: 501, note: 'Too large for support role' })
      .expect(403);
    expect(tooLarge.body.error.code).toBe(ErrorCode.ADMIN_ROLE_REQUIRED);

    // super_admin can adjust > 500
    const superRes = await request(server)
      .post('/admin/wallets/u_adm/adjust')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_super')
      .set('X-Admin-Role', 'super_admin')
      .send({ delta: 600, note: 'Super admin compensation adjustment' })
      .expect(200);
    expect(superRes.body.data.balance).toBe(1100);

    // Check ledger meta stores admin_id and note
    const ledgerRow = await prisma.ledger.findUnique({
      where: { id: superRes.body.data.ledger_id },
    });
    expect(ledgerRow?.reason).toBe('adjustment');
    expect(ledgerRow?.meta).toMatchObject({
      admin_id: 'adm_super',
      note: 'Super admin compensation adjustment',
    });

    // Cannot adjust below balance 0
    const floorErr = await request(server)
      .post('/admin/wallets/u_adm/adjust')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_super')
      .set('X-Admin-Role', 'super_admin')
      .send({ delta: -2000, note: 'Attempted overdraft debit' })
      .expect(409);
    expect(floorErr.body.error.code).toBe(ErrorCode.INSUFFICIENT_COINS);
    expect(await ledgerService.getBalance('u_adm')).toBe(1100);

    const admView = await request(server)
      .get('/admin/wallets/u_adm')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .expect(200);
    expect(admView.body.data.balance).toBe(1100);

    await jobsService.runReconciliationJob();
    const recRes = await request(server)
      .get('/admin/reconciliation')
      .set('X-Internal-Token', internalToken)
      .set('X-Admin-Id', 'adm_1')
      .set('X-Admin-Role', 'support')
      .expect(200);
    expect(recRes.body.data.runs).toHaveLength(1);
    expect(recRes.body.data.runs[0].mismatches).toBe(0);
  });

  it('jobs: hold expiry forfeits stale holds, reconciliation detects corrupted balance without fixing it, and cleanup deletes >30d processed_events', async () => {
    const now = new Date('2026-12-09T12:00:00Z');

    // 1. Hold expiry job
    await holdsService.handleActivityFlagged({
      activity_id: 'a_job_stale',
      owner_id: 'u_job',
      owner_type: 'user',
      type: 'run',
      distance_m: 5000,
      duration_s: 1500,
      avg_pace_s_per_km: 300,
    });
    await prisma.hold.update({
      where: { activity_id: 'a_job_stale' },
      data: { created_at: new Date(now.getTime() - 46 * MS_PER_DAY) },
    });
    const expRes = await jobsService.runHoldExpiryJob(now);
    expect(expRes).toEqual({ skipped: false, expiredCount: 1 });
    const expiredHold = await prisma.hold.findUnique({ where: { activity_id: 'a_job_stale' } });
    expect(expiredHold?.state).toBe('forfeited');
    expect(expiredHold?.resolution).toBe('expired');

    // 2. Reconciliation detects deliberately corrupted balance and NEVER auto-fixes it
    await ledgerService.credit({
      owner_id: 'u_corrupt',
      owner_type: 'user',
      amount: 100,
      reason: 'adjustment',
      idempotency_key: 'seed-corrupt',
    });
    await prisma.$executeRaw`UPDATE "balances" SET "balance" = 999 WHERE "owner_id" = 'u_corrupt'`;

    const recRes = await jobsService.runReconciliationJob(now, 1);
    expect(recRes.skipped).toBe(false);
    expect(recRes.mismatches).toBe(1);
    expect(recRes.detail).toEqual([
      { owner_id: 'u_corrupt', balance: 999, ledger_sum: 100, diff: 899 },
    ]);
    // Balance remains untouched (never auto-fixes)
    expect(await ledgerService.getBalance('u_corrupt')).toBe(999);

    // 3. Processed-events cleanup (> 30 days)
    await prisma.processedEvent.createMany({
      data: [
        { event_id: 'ev_old', processed_at: new Date(now.getTime() - 31 * MS_PER_DAY) },
        { event_id: 'ev_recent', processed_at: new Date(now.getTime() - 5 * MS_PER_DAY) },
      ],
    });
    const cleanupRes = await jobsService.runProcessedEventsCleanupJob(now);
    expect(cleanupRes).toEqual({ skipped: false, deletedCount: 1 });
    expect(await prisma.processedEvent.findUnique({ where: { event_id: 'ev_old' } })).toBeNull();
    expect(
      await prisma.processedEvent.findUnique({ where: { event_id: 'ev_recent' } }),
    ).not.toBeNull();
  });

  it('shop DB catalogue, concurrent purchases, equip swap, consumable use, and admin shop CRUD', async () => {
    const server = app.getHttpServer();
    const superAdminHeaders = {
      'X-Internal-Token': internalToken,
      'X-Admin-Id': 'adm_super',
      'X-Admin-Role': 'super_admin',
    };
    const supportHeaders = {
      'X-Internal-Token': internalToken,
      'X-Admin-Id': 'adm_support',
      'X-Admin-Role': 'support',
    };

    // 1. Admin creates a Pro-only theme + second normal theme in card_theme + expired promo
    await request(server)
      .post('/admin/shop/items')
      .set(supportHeaders)
      .send({ id: 'theme_gold', name: 'Gold', category: 'card_theme', price: 200 })
      .expect(403);

    await request(server)
      .post('/admin/shop/items')
      .set(superAdminHeaders)
      .send({
        id: 'theme_cobalt',
        name: 'Cobalt Pro',
        description: 'Exclusive Pro theme.',
        category: 'card_theme',
        price: 120,
        is_pro_only: true,
        max_owned: 2,
        sort_order: 5,
        preview: { icon_key: 'card_theme_cobalt', colors: ['#1E3A8A'] },
      })
      .expect(201);

    await request(server)
      .post('/admin/shop/items')
      .set(superAdminHeaders)
      .send({
        id: 'theme_expired',
        name: 'Expired',
        category: 'card_theme',
        price: 50,
        available_to: '2020-01-01T00:00:00.000Z',
      })
      .expect(201);

    const tokenNonPro = await signJwt('u_nonpro', 'user', false);
    const tokenPro = await signJwt('u_pro', 'user', true);
    const tokenGuest = await signJwt('g_browse', 'guest', false);

    // 2. Per-user catalogue flags (guest, non-Pro, Pro) and expired item filtered out
    const guestCat = await request(server)
      .get('/v1/shop/items')
      .set('Authorization', `Bearer ${tokenGuest}`)
      .expect(200);
    expect(guestCat.body.data.items.some((i: { id: string }) => i.id === 'theme_expired')).toBe(
      false,
    );
    expect(guestCat.body.data.items[0]).toMatchObject({
      id: 'theme_cobalt',
      can_buy: false,
      cannot_buy_reason: 'account_required',
    });

    const nonProCat = await request(server)
      .get('/v1/shop/items')
      .set('Authorization', `Bearer ${tokenNonPro}`)
      .expect(200);
    expect(
      nonProCat.body.data.items.find((i: { id: string }) => i.id === 'theme_cobalt'),
    ).toMatchObject({
      is_pro_only: true,
      can_buy: false,
      cannot_buy_reason: 'pro_only',
    });

    await ledgerService.credit({
      owner_id: 'u_nonpro',
      owner_type: 'user',
      amount: 500,
      reason: 'adjustment',
      idempotency_key: 'seed-nonpro',
    });
    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenNonPro}`)
      .set('Idempotency-Key', 'nonpro-buy-pro')
      .send({ item_id: 'theme_cobalt' })
      .expect(403)
      .expect((res) => {
        expect(res.body.error.code).toBe(ErrorCode.PRO_REQUIRED);
      });

    // Insufficient coins shortfall check
    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-broke')
      .send({ item_id: 'theme_dusk' })
      .expect(402)
      .expect((res) => {
        expect(res.body.error.code).toBe(ErrorCode.INSUFFICIENT_COINS);
        expect(res.body.error.details.shortfall).toBe(150);
      });

    // Concurrent purchases with funds for only ONE item (150 coins -> buy Dusk 150 twice in parallel)
    await ledgerService.credit({
      owner_id: 'u_race_one',
      owner_type: 'user',
      amount: 150,
      reason: 'adjustment',
      idempotency_key: 'seed-race-one',
    });
    const tokenRace = await signJwt('u_race_one', 'user', false);
    const [raceResA, raceResB] = await Promise.all([
      request(server)
        .post('/v1/shop/purchase')
        .set('Authorization', `Bearer ${tokenRace}`)
        .set('Idempotency-Key', 'race-diff-1')
        .send({ item_id: 'theme_dusk' }),
      request(server)
        .post('/v1/shop/purchase')
        .set('Authorization', `Bearer ${tokenRace}`)
        .set('Idempotency-Key', 'race-diff-2')
        .send({ item_id: 'route_amber' }),
    ]);
    const raceStatuses = [raceResA.status, raceResB.status].sort();
    // Either Dusk (150) wins and Amber fails 402, or Amber (60) wins and Dusk fails 402
    expect(raceStatuses).toEqual([200, 402]);
    expect(await ledgerService.getBalance('u_race_one')).toBeGreaterThanOrEqual(0);

    // 3. Pro buys Cobalt twice (max_owned = 2 -> 3rd gets MAX_REACHED), buys Dusk, equips swap
    await ledgerService.credit({
      owner_id: 'u_pro',
      owner_type: 'user',
      amount: 1000,
      reason: 'adjustment',
      idempotency_key: 'seed-pro',
    });
    const buyCobalt = await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-cob-1')
      .send({ item_id: 'theme_cobalt' })
      .expect(200);
    expect(buyCobalt.body.data).toMatchObject({
      balance_before: 1000,
      balance_after: 880,
      category: 'card_theme',
    });
    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-cob-2')
      .send({ item_id: 'theme_cobalt' })
      .expect(200);
    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-cob-3')
      .send({ item_id: 'theme_cobalt' })
      .expect(409)
      .expect((res) => {
        expect(res.body.error.code).toBe(ErrorCode.MAX_REACHED);
      });

    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-dusk-1')
      .send({ item_id: 'theme_dusk' })
      .expect(200);

    // Equip Cobalt then swap to Dusk in same category
    const equip1 = await request(server)
      .put('/v1/shop/owned/theme_cobalt/equip')
      .set('Authorization', `Bearer ${tokenPro}`)
      .send({ equipped: true })
      .expect(200);
    expect(
      equip1.body.data.items.find((i: { item_id: string }) => i.item_id === 'theme_cobalt')
        .equipped,
    ).toBe(true);

    const equip2 = await request(server)
      .put('/v1/shop/owned/theme_dusk/equip')
      .set('Authorization', `Bearer ${tokenPro}`)
      .send({ equipped: true })
      .expect(200);
    expect(
      equip2.body.data.items.find((i: { item_id: string }) => i.item_id === 'theme_dusk').equipped,
    ).toBe(true);
    expect(
      equip2.body.data.items.find((i: { item_id: string }) => i.item_id === 'theme_cobalt')
        .equipped,
    ).toBe(false);

    // Streak freeze repeated purchase + consumable use
    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-sf-1')
      .send({ item_id: 'streak_freeze' })
      .expect(200);
    await request(server)
      .post('/v1/shop/purchase')
      .set('Authorization', `Bearer ${tokenPro}`)
      .set('Idempotency-Key', 'pro-sf-2')
      .send({ item_id: 'streak_freeze' })
      .expect(200);

    await request(server)
      .put('/v1/shop/owned/streak_freeze/equip')
      .set('Authorization', `Bearer ${tokenPro}`)
      .send({ equipped: true })
      .expect(422)
      .expect((res) => {
        expect(res.body.error.code).toBe(ErrorCode.ITEM_NOT_EQUIPPABLE);
      });

    const invBeforeUse = await request(server)
      .get('/internal/consumables/streak_freeze/inventory?owner_id=u_pro')
      .set('X-Internal-Token', internalToken)
      .expect(200);
    expect(invBeforeUse.body.data).toMatchObject({
      shop_item_id: 'streak_freeze',
      price: 100,
      is_active: true,
      is_consumable: true,
      available: 2,
    });

    const useRes = await request(server)
      .post('/internal/consumables/use')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'use-sf-1')
      .send({ owner_id: 'u_pro', item_id: 'streak_freeze', quantity: 1, ref_id: '2026-12-18' })
      .expect(200);
    expect(useRes.body.data.remaining_quantity).toBe(1);

    // Compensating release restores quantity cleanly on /internal/consumables/.../inventory and /v1/shop/owned
    const relRes = await request(server)
      .post('/internal/consumables/release')
      .set('X-Internal-Token', internalToken)
      .send({ idempotency_key: 'use-sf-1', reason: 'progression_tx_rollback' })
      .expect(200);
    expect(relRes.body.data).toMatchObject({
      released: true,
      replayed: false,
      remaining_quantity: 2,
    });

    const ownedAfterRelease = await request(server)
      .get('/v1/shop/owned')
      .set('Authorization', `Bearer ${tokenPro}`)
      .expect(200);
    expect(
      ownedAfterRelease.body.data.items.find(
        (i: { item_id: string }) => i.item_id === 'streak_freeze',
      )?.quantity,
    ).toBe(2);

    // Re-consuming with a new key decrements back to 1
    const useAgain = await request(server)
      .post('/internal/consumables/use')
      .set('X-Internal-Token', internalToken)
      .set('Idempotency-Key', 'use-sf-2')
      .send({ owner_id: 'u_pro', item_id: 'streak_freeze', quantity: 1, ref_id: '2026-12-18' })
      .expect(200);
    expect(useAgain.body.data.remaining_quantity).toBe(1);

    // Admin repricing + deactivating keeps owned item for Pro & leaves past prices intact
    await request(server)
      .patch('/admin/shop/items/theme_cobalt')
      .set(supportHeaders)
      .send({ price: 999 })
      .expect(403);
    await request(server)
      .patch('/admin/shop/items/theme_cobalt')
      .set(superAdminHeaders)
      .send({ price: 300, is_active: false })
      .expect(200);

    const ownedAfterDeactivate = await request(server)
      .get('/v1/shop/owned')
      .set('Authorization', `Bearer ${tokenPro}`)
      .expect(200);
    const ownedCobalt = ownedAfterDeactivate.body.data.items.find(
      (i: { item_id: string }) => i.item_id === 'theme_cobalt',
    );
    expect(ownedCobalt).toBeDefined();
    expect(ownedCobalt.price).toBe(120);
  });
});
