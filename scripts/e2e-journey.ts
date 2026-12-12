import type {
  ActivityUploadPayload,
  DevConfig,
  RiskConfigSummary,
  WsCollector,
} from './e2e-helpers.ts';
import {
  api,
  buildCheatTrackPayload,
  buildHonestRunPayload,
  buildLevelTargetRunPayload,
  connectRoomWs,
  decodeJwtPayload,
  extractErrorCode,
  getLastRequestMeta,
  getLastResponseMeta,
  loadDevConfig,
  loadRiskConfig,
  loginAdmin,
  sleep,
  uniqueTag,
  unwrapEnvelope,
  uploadGzippedActivity,
  waitFor,
} from './e2e-helpers.ts';

interface JourneyContext {
  cfg: DevConfig;
  riskCfg: RiskConfigSummary;
  slotCounter: number;
  guestId?: string;
  guestToken?: string;
  honestId?: string;
  honestCoins?: number;
  cheatId?: string;
  userId?: string;
  userEmail?: string;
  userPassword?: string;
  userToken?: string;
  userRefreshToken?: string;
  adminToken?: string;
  lastStepCoins?: number;
}

function nextSlot(ctx: JourneyContext): number {
  ctx.slotCounter += 1;
  return ctx.slotCounter;
}

function assertStatus(actual: number, expected: number | number[], context: string): void {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(actual)) {
    throw new Error(`${context}: expected HTTP ${allowed.join('/')}, got ${actual}`);
  }
}

function assertErrorCode(body: unknown, expectedCodes: string | string[], context: string): void {
  const allowed = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  const actual = extractErrorCode(body);
  if (!actual || !allowed.includes(actual)) {
    throw new Error(
      `${context}: expected error.code ${allowed.join('/')}, got "${String(actual)}"`,
    );
  }
}

async function createGuest(ctx: JourneyContext): Promise<{ guestId: string; guestToken: string }> {
  const deviceId = uniqueTag('dev');
  const res = await api('POST', `${ctx.cfg.gatewayUrl}/v1/guests`, {
    json: { device_id: deviceId },
  });
  assertStatus(res.status, [200, 201], 'POST /v1/guests');
  const data = unwrapEnvelope(res.body);
  const guestId = data['guest_id'];
  const accessToken = data['access_token'];
  if (typeof guestId !== 'string' || typeof accessToken !== 'string') {
    throw new Error('POST /v1/guests response missing guest_id or access_token');
  }
  ctx.guestId = guestId;
  ctx.guestToken = accessToken;
  return { guestId, guestToken: accessToken };
}

async function signupFreshUser(
  ctx: JourneyContext,
  opts: { mergeGuestId?: string; guestToken?: string; prefix?: string } = {},
): Promise<{ userId: string; accessToken: string; refreshToken: string; email: string; password: string }> {
  const tag = uniqueTag(opts.prefix ?? 'e2euser');
  const email = `${tag}@example.com`;
  const password = 'E2eRunnerPass123!';
  const headers: Record<string, string> = {};
  if (opts.guestToken) {
    headers['Authorization'] = `Bearer ${opts.guestToken}`;
  }

  const res = await api('POST', `${ctx.cfg.gatewayUrl}/v1/auth/signup`, {
    headers,
    json: {
      provider: 'email',
      email,
      password,
      display_name: `Runner ${tag.slice(-6)}`,
      ...(opts.mergeGuestId ? { merge_guest_id: opts.mergeGuestId } : {}),
    },
  });
  assertStatus(res.status, 201, 'POST /v1/auth/signup');
  const data = unwrapEnvelope(res.body);
  const userId = data['user_id'];
  const accessToken = data['access_token'];
  const refreshToken = data['refresh_token'];
  if (
    typeof userId !== 'string' ||
    typeof accessToken !== 'string' ||
    typeof refreshToken !== 'string'
  ) {
    throw new Error('POST /v1/auth/signup missing user_id/access_token/refresh_token');
  }
  return { userId, accessToken, refreshToken, email, password };
}

async function ensureUser(ctx: JourneyContext): Promise<{
  userId: string;
  userToken: string;
  userRefreshToken: string;
  userEmail: string;
  userPassword: string;
}> {
  if (ctx.userId && ctx.userToken && ctx.userRefreshToken && ctx.userEmail && ctx.userPassword) {
    return {
      userId: ctx.userId,
      userToken: ctx.userToken,
      userRefreshToken: ctx.userRefreshToken,
      userEmail: ctx.userEmail,
      userPassword: ctx.userPassword,
    };
  }
  const u = await signupFreshUser(ctx);
  ctx.userId = u.userId;
  ctx.userToken = u.accessToken;
  ctx.userRefreshToken = u.refreshToken;
  ctx.userEmail = u.email;
  ctx.userPassword = u.password;
  return {
    userId: u.userId,
    userToken: u.accessToken,
    userRefreshToken: u.refreshToken,
    userEmail: u.email,
    userPassword: u.password,
  };
}

async function ensureAdminToken(ctx: JourneyContext): Promise<string> {
  if (!ctx.adminToken) {
    const login = await loginAdmin(ctx.cfg);
    ctx.adminToken = login.accessToken;
  }
  return ctx.adminToken;
}

async function submitAndAwaitVerified(
  ctx: JourneyContext,
  token: string,
  payload: ActivityUploadPayload,
): Promise<{ activityId: string; coinsAwarded: number }> {
  const uploadRes = await uploadGzippedActivity(ctx.cfg.gatewayUrl, token, payload);
  assertStatus(uploadRes.status, [200, 202], 'POST /v1/activities');
  const upData = unwrapEnvelope(uploadRes.body);
  const activityId = upData['activity_id'];
  if (typeof activityId !== 'string') {
    throw new Error('POST /v1/activities missing activity_id');
  }

  const detail = await waitFor<Record<string, unknown>>(
    async () => {
      const r = await api('GET', `${ctx.cfg.gatewayUrl}/v1/activities/${activityId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.status !== 200) return null;
      const d = unwrapEnvelope(r.body);
      if (d['status'] === 'verified' && typeof d['coins_awarded'] === 'number' && d['coins_awarded'] > 0) {
        return d;
      }
      if (d['status'] === 'rejected' || d['status'] === 'needs_review') {
        throw new Error(`Expected verified run, got status="${String(d['status'])}" for ${activityId}`);
      }
      return null;
    },
    90_000,
    `activity ${activityId} verified with coins_awarded > 0`,
  );

  return { activityId, coinsAwarded: Number(detail['coins_awarded']) };
}

async function submitAndAwaitNeedsReview(
  ctx: JourneyContext,
  token: string,
  payload: ActivityUploadPayload,
): Promise<string> {
  const uploadRes = await uploadGzippedActivity(ctx.cfg.gatewayUrl, token, payload);
  assertStatus(uploadRes.status, [200, 202], 'POST /v1/activities');
  const upData = unwrapEnvelope(uploadRes.body);
  const activityId = upData['activity_id'];
  if (typeof activityId !== 'string') {
    throw new Error('POST /v1/activities missing activity_id');
  }

  await waitFor<Record<string, unknown>>(
    async () => {
      const r = await api('GET', `${ctx.cfg.gatewayUrl}/v1/activities/${activityId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.status !== 200) return null;
      const d = unwrapEnvelope(r.body);
      if (d['status'] === 'needs_review') return d;
      if (d['status'] === 'verified' || d['status'] === 'rejected') {
        throw new Error(`Expected needs_review for cheat track, got status="${String(d['status'])}"`);
      }
      return null;
    },
    90_000,
    `activity ${activityId} status needs_review`,
  );

  return activityId;
}

async function getWallet(ctx: JourneyContext, token: string): Promise<{ balance: number; held: number }> {
  const res = await api('GET', `${ctx.cfg.gatewayUrl}/v1/wallet`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assertStatus(res.status, 200, 'GET /v1/wallet');
  const d = unwrapEnvelope(res.body);
  return { balance: Number(d['balance'] ?? 0), held: Number(d['held'] ?? 0) };
}

async function getLevels(ctx: JourneyContext, token: string): Promise<Record<string, unknown>> {
  const res = await api('GET', `${ctx.cfg.gatewayUrl}/v1/levels`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assertStatus(res.status, 200, 'GET /v1/levels');
  return unwrapEnvelope(res.body);
}

// ── Steps 1..13 ───────────────────────────────────────────────────────────────

async function step1Guest(ctx: JourneyContext): Promise<void> {
  await createGuest(ctx);
}

async function step2HonestRun(ctx: JourneyContext): Promise<void> {
  if (!ctx.guestToken) {
    await createGuest(ctx);
  }
  const payload = buildHonestRunPayload(nextSlot(ctx));
  const { activityId, coinsAwarded } = await submitAndAwaitVerified(ctx, ctx.guestToken!, payload);
  ctx.honestId = activityId;
  ctx.honestCoins = coinsAwarded;

  await waitFor(
    async () => {
      const w = await getWallet(ctx, ctx.guestToken!);
      return w.balance >= coinsAwarded ? w : null;
    },
    90_000,
    `wallet balance >= ${coinsAwarded} after honest run`,
  );
}

async function step3CheatTrack(ctx: JourneyContext): Promise<void> {
  if (!ctx.guestToken) {
    await createGuest(ctx);
  }
  const payload = buildCheatTrackPayload(nextSlot(ctx), ctx.riskCfg);
  const cheatId = await submitAndAwaitNeedsReview(ctx, ctx.guestToken!, payload);
  ctx.cheatId = cheatId;

  await waitFor(
    async () => {
      const w = await getWallet(ctx, ctx.guestToken!);
      return w.held > 0 ? w : null;
    },
    90_000,
    'wallet held > 0 after cheat track',
  );
}

async function step4GuestSignupMerge(ctx: JourneyContext): Promise<void> {
  if (!ctx.guestId || !ctx.guestToken) {
    await step2HonestRun(ctx);
    await step3CheatTrack(ctx);
  }
  const signed = await signupFreshUser(ctx, {
    mergeGuestId: ctx.guestId,
    guestToken: ctx.guestToken,
    prefix: 'merged',
  });
  ctx.userId = signed.userId;
  ctx.userToken = signed.accessToken;
  ctx.userRefreshToken = signed.refreshToken;
  ctx.userEmail = signed.email;
  ctx.userPassword = signed.password;

  const expectedIds = [ctx.honestId, ctx.cheatId].filter((x): x is string => Boolean(x));

  await waitFor(
    async () => {
      const listRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/activities?limit=50`, {
        headers: { Authorization: `Bearer ${ctx.userToken!}` },
      });
      if (listRes.status !== 200) return null;
      const listData = unwrapEnvelope(listRes.body);
      const items = Array.isArray(listData['items']) ? listData['items'] : [];
      const ids = new Set(
        items
          .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
          .map((i) => String(i['id'] ?? '')),
      );
      if (!expectedIds.every((id) => ids.has(id))) {
        return null;
      }

      const w = await getWallet(ctx, ctx.userToken!);
      const minBal = ctx.honestCoins ?? 1;
      if (w.balance < minBal || (ctx.cheatId && w.held <= 0)) {
        return null;
      }
      return true;
    },
    90_000,
    'guest-to-user activity and wallet merge completion',
  );
}

async function step5AppealAndResolve(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  if (!ctx.cheatId) {
    ctx.cheatId = await submitAndAwaitNeedsReview(
      ctx,
      user.userToken,
      buildCheatTrackPayload(nextSlot(ctx), ctx.riskCfg),
    );
    await waitFor(
      async () => ((await getWallet(ctx, user.userToken)).held > 0 ? true : null),
      90_000,
      'held coins > 0 before appeal',
    );
  }

  const walletBefore = await getWallet(ctx, user.userToken);
  const appealRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/activities/${ctx.cheatId}/appeal`, {
    headers: { Authorization: `Bearer ${user.userToken}` },
    json: { reason: 'GPS signal drifted under bridge during workout.' },
  });
  assertStatus(appealRes.status, 201, 'POST /v1/activities/{id}/appeal');
  const appealId = unwrapEnvelope(appealRes.body)['appeal_id'];
  if (typeof appealId !== 'string') {
    throw new Error('Appeal response missing appeal_id');
  }

  const adminToken = await ensureAdminToken(ctx);

  const reviewItem = await waitFor<Record<string, unknown>>(
    async () => {
      const r = await api('GET', `${ctx.cfg.adminUrl}/admin-api/reviews?status=all&limit=100`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (r.status !== 200) return null;
      const items = unwrapEnvelope(r.body)['items'];
      if (!Array.isArray(items)) return null;
      return (
        items.find(
          (it): it is Record<string, unknown> =>
            Boolean(it && typeof it === 'object' && it['activity_id'] === ctx.cheatId),
        ) ?? null
      );
    },
    90_000,
    `admin review item for ${ctx.cheatId}`,
  );

  const assessmentId = String(reviewItem['assessment_id']);
  const detailRes = await api('GET', `${ctx.cfg.adminUrl}/admin-api/reviews/${assessmentId}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assertStatus(detailRes.status, 200, 'GET /admin-api/reviews/{assessment_id}');

  const appealsListRes = await api(
    'GET',
    `${ctx.cfg.adminUrl}/admin-api/appeals?status=open&limit=100`,
    { headers: { Authorization: `Bearer ${adminToken}` } },
  );
  assertStatus(appealsListRes.status, 200, 'GET /admin-api/appeals');
  const appealItems = unwrapEnvelope(appealsListRes.body)['items'];
  if (
    !Array.isArray(appealItems) ||
    !appealItems.some((a) => a && typeof a === 'object' && a['id'] === appealId)
  ) {
    throw new Error(`Appeal ${appealId} not found in /admin-api/appeals`);
  }

  const decideRes = await api(
    'POST',
    `${ctx.cfg.adminUrl}/admin-api/appeals/${appealId}/decision`,
    {
      headers: { Authorization: `Bearer ${adminToken}` },
      json: {
        outcome: 'overturned',
        note: 'Verified route and cadence splits in E2E appeal resolution.',
      },
    },
  );
  assertStatus(decideRes.status, 200, 'POST /admin-api/appeals/{id}/decision');

  await waitFor(
    async () => {
      const actRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/activities/${ctx.cheatId}`, {
        headers: { Authorization: `Bearer ${user.userToken}` },
      });
      if (actRes.status !== 200) return null;
      const act = unwrapEnvelope(actRes.body);
      if (act['status'] !== 'verified') return null;

      const w = await getWallet(ctx, user.userToken);
      if (w.held !== 0 || w.balance <= walletBefore.balance) return null;

      const accRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/me/level-access`, {
        headers: { Authorization: `Bearer ${user.userToken}` },
      });
      if (accRes.status !== 200) return null;
      const acc = unwrapEnvelope(accRes.body);
      if (acc['levels_available'] !== true) return null;
      return true;
    },
    90_000,
    'appealed activity verified, held released, and levels available',
  );
}

async function step6Levels(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  const beforeLevels = await getLevels(ctx, user.userToken);
  const currentLevel = Number(beforeLevels['current_level']);
  const levelItems = (beforeLevels['levels'] ?? []) as Array<Record<string, unknown>>;
  const targetDef = levelItems.find((l) => Number(l['level']) === currentLevel);
  if (!targetDef) {
    throw new Error(`Current level ${currentLevel} not found in GET /v1/levels`);
  }
  const target = (targetDef['target'] ?? {}) as Record<string, unknown>;
  const targetDistanceM = Number(target['distance_m']);
  const maxTimeS = Number(target['max_time_s']);
  const coinReward = Number(targetDef['coin_reward'] ?? 0);

  const walletBefore = await getWallet(ctx, user.userToken);
  const payload = buildLevelTargetRunPayload(targetDistanceM, maxTimeS, nextSlot(ctx));
  const { coinsAwarded } = await submitAndAwaitVerified(ctx, user.userToken, payload);

  await waitFor(
    async () => {
      const afterLevels = await getLevels(ctx, user.userToken);
      if (Number(afterLevels['current_level']) <= currentLevel) return null;
      const w = await getWallet(ctx, user.userToken);
      if (w.balance < walletBefore.balance + coinsAwarded + coinReward) return null;
      return true;
    },
    90_000,
    `level advance beyond ${currentLevel} and level reward (${coinReward}) credited`,
  );
}

async function step7Skips(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  const adminToken = await ensureAdminToken(ctx);

  // Capture original active config before mutating settings so rollback & restoration assertions work across reruns.
  const cfgBeforeRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/config`);
  assertStatus(cfgBeforeRes.status, 200, 'GET /v1/config (before)');
  const cfgBefore = unwrapEnvelope(cfgBeforeRes.body);
  const originalCeiling = Number(cfgBefore['coin_skip_ceiling']);
  const originalConfigVersion = Number(cfgBefore['version']);
  if (!Number.isInteger(originalCeiling) || originalCeiling < 2) {
    throw new Error(`Unexpected original coin_skip_ceiling in GET /v1/config: ${String(cfgBefore['coin_skip_ceiling'])}`);
  }

  const adjRes = await api('POST', `${ctx.cfg.adminUrl}/admin-api/users/${user.userId}/adjust-coins`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    json: { delta: 5000, note: 'E2E coin grant for level skip verification.' },
  });
  assertStatus(adjRes.status, 200, 'POST /admin-api/users/{id}/adjust-coins');

  const levelsBefore = await getLevels(ctx, user.userToken);
  const startLevel = Number(levelsBefore['current_level']);
  const currentItemBefore = ((levelsBefore['levels'] ?? []) as Array<Record<string, unknown>>).find(
    (l) => Number(l['level']) === startLevel,
  );
  if (!currentItemBefore || currentItemBefore['can_skip'] !== true) {
    throw new Error(
      `Expected current level ${startLevel} to report can_skip=true before skip, got ${String(currentItemBefore?.['can_skip'])}`,
    );
  }
  const walletBefore = await getWallet(ctx, user.userToken);

  const skipKey = uniqueTag('skip');
  const skipRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/levels/skip`, {
    headers: {
      Authorization: `Bearer ${user.userToken}`,
      'Idempotency-Key': skipKey,
    },
    json: { from_level: startLevel, levels: 1 },
  });
  assertStatus(skipRes.status, 200, 'POST /v1/levels/skip');
  const skipData = unwrapEnvelope(skipRes.body);
  const skipCost = Number(skipData['cost'] ?? 0);
  const afterSkipLevel = Number(skipData['current_level']);
  if (afterSkipLevel !== startLevel + 1) {
    throw new Error(`Expected current_level=${startLevel + 1} after skip, got ${afterSkipLevel}`);
  }

  const levelsAfter = await getLevels(ctx, user.userToken);
  const levelsAfterList = (levelsAfter['levels'] ?? []) as Array<Record<string, unknown>>;
  const skippedItem = levelsAfterList.find((l) => Number(l['level']) === startLevel);
  if (!skippedItem || skippedItem['state'] !== 'skipped') {
    throw new Error(`Expected level ${startLevel} state='skipped', got ${String(skippedItem?.['state'])}`);
  }

  // progression-service evaluates lvl.level !== current_level before ABOVE_CEILING / PREMIUM_ONLY,
  // so non-current premium_only levels (13..14) legitimately report NOT_CURRENT alongside preview metadata.
  const premiumLevels = levelsAfterList.filter((l) => l['premium_only'] === true);
  if (premiumLevels.length === 0) {
    throw new Error('No premium_only levels found in GET /v1/levels');
  }
  for (const prem of premiumLevels) {
    const premNum = Number(prem['level']);
    const premPreview = prem['premium_preview'] as Record<string, unknown> | null | undefined;
    if (prem['can_skip'] !== false) {
      throw new Error(`Expected premium_only level ${premNum} can_skip=false, got ${String(prem['can_skip'])}`);
    }
    if (prem['preview'] !== true || premPreview?.['upgrade_required'] !== true) {
      throw new Error(`Expected premium_only level ${premNum} preview=true and upgrade_required=true`);
    }
    if (prem['skip_block_reason'] !== 'NOT_CURRENT') {
      throw new Error(
        `Expected premium_only level ${premNum} skip_block_reason='NOT_CURRENT', got ${String(prem['skip_block_reason'])}`,
      );
    }
  }

  const walletAfterFirstSkip = await getWallet(ctx, user.userToken);
  if (walletAfterFirstSkip.balance !== walletBefore.balance - skipCost) {
    throw new Error(
      `Expected wallet balance ${walletBefore.balance - skipCost} after skip, got ${walletAfterFirstSkip.balance}`,
    );
  }

  // Repeat with the exact same Idempotency-Key: no second debit
  const replayRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/levels/skip`, {
    headers: {
      Authorization: `Bearer ${user.userToken}`,
      'Idempotency-Key': skipKey,
    },
    json: { from_level: startLevel, levels: 1 },
  });
  assertStatus(replayRes.status, 200, 'POST /v1/levels/skip (idempotent replay)');
  const replayData = unwrapEnvelope(replayRes.body);
  if (replayData['replayed'] !== true) {
    throw new Error(`Expected replayed=true on duplicate Idempotency-Key skip`);
  }
  const walletAfterReplay = await getWallet(ctx, user.userToken);
  if (walletAfterReplay.balance !== walletAfterFirstSkip.balance) {
    throw new Error('Duplicate Idempotency-Key skip debited wallet a second time');
  }

  // Publish lower coin_skip_ceiling and verify ABOVE_CEILING view + 403 SKIP_ABOVE_CEILING; always rollback in finally
  const draftRes = await api('GET', `${ctx.cfg.adminUrl}/admin-api/config/draft`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assertStatus(draftRes.status, 200, 'GET /admin-api/config/draft');
  const draftData = unwrapEnvelope(draftRes.body);
  const rollbackVersion =
    Number.isInteger(originalConfigVersion) && originalConfigVersion >= 1
      ? originalConfigVersion
      : Number(draftData['base_version'] ?? 1);
  const merged = (draftData['merged_snapshot'] ?? {}) as Record<string, unknown>;
  const currentSettings = (merged['settings'] ?? {}) as Record<string, unknown>;

  const lowerCeiling = Math.max(1, Math.min(afterSkipLevel - 1, originalCeiling - 1));
  let publishedTemporary = false;

  try {
    const putRes = await api('PUT', `${ctx.cfg.adminUrl}/admin-api/config/settings`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      json: { ...currentSettings, coin_skip_ceiling: lowerCeiling },
    });
    assertStatus(putRes.status, 200, 'PUT /admin-api/config/settings');

    const pubRes = await api('POST', `${ctx.cfg.adminUrl}/admin-api/config/publish`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      json: { summary: 'E2E test temporarily lowering coin_skip_ceiling' },
    });
    assertStatus(pubRes.status, [200, 201], 'POST /admin-api/config/publish');
    publishedTemporary = true;

    const loweredView = await waitFor<Record<string, unknown>>(
      async () => {
        const lv = await getLevels(ctx, user.userToken);
        return Number(lv['coin_skip_ceiling']) === lowerCeiling ? lv : null;
      },
      90_000,
      `progression-service coin_skip_ceiling=${lowerCeiling} after config.published`,
    );

    const loweredCurrentItem = ((loweredView['levels'] ?? []) as Array<Record<string, unknown>>).find(
      (l) => Number(l['level']) === afterSkipLevel,
    );
    if (
      !loweredCurrentItem ||
      loweredCurrentItem['can_skip'] !== false ||
      loweredCurrentItem['skip_block_reason'] !== 'ABOVE_CEILING'
    ) {
      throw new Error(
        `Expected level ${afterSkipLevel} can_skip=false and skip_block_reason='ABOVE_CEILING' while ceiling=${lowerCeiling}, got can_skip=${String(loweredCurrentItem?.['can_skip'])} reason=${String(loweredCurrentItem?.['skip_block_reason'])}`,
      );
    }

    const aboveRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/levels/skip`, {
      headers: {
        Authorization: `Bearer ${user.userToken}`,
        'Idempotency-Key': uniqueTag('skip-above'),
      },
      json: { from_level: afterSkipLevel, levels: 1 },
    });
    assertStatus(aboveRes.status, 403, 'POST /v1/levels/skip (above ceiling)');
    assertErrorCode(aboveRes.body, 'SKIP_ABOVE_CEILING', 'skip above ceiling');
  } finally {
    if (publishedTemporary) {
      await api('POST', `${ctx.cfg.adminUrl}/admin-api/config/rollback`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        json: { version: rollbackVersion, summary: 'E2E restore original config version' },
      });
    }
  }

  // Verify config-service and progression-service both restored the exact original coin_skip_ceiling
  await waitFor(
    async () => {
      const cfgAfterRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/config`);
      if (cfgAfterRes.status !== 200) return null;
      const cfgAfter = unwrapEnvelope(cfgAfterRes.body);
      if (Number(cfgAfter['coin_skip_ceiling']) !== originalCeiling) return null;
      const lv = await getLevels(ctx, user.userToken);
      return Number(lv['coin_skip_ceiling']) === originalCeiling ? true : null;
    },
    30_000,
    `GET /v1/config and GET /v1/levels coin_skip_ceiling=${originalCeiling} after rollback`,
  );

  const restoredLevels = await getLevels(ctx, user.userToken);
  const restoredCurrentItem = ((restoredLevels['levels'] ?? []) as Array<Record<string, unknown>>).find(
    (l) => Number(l['level']) === afterSkipLevel,
  );
  if (!restoredCurrentItem || restoredCurrentItem['can_skip'] !== true) {
    throw new Error(
      `Expected restored level ${afterSkipLevel} can_skip=true, got ${String(restoredCurrentItem?.['can_skip'])}`,
    );
  }
}

async function step8BlockAndUnblock(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  const adminToken = await ensureAdminToken(ctx);

  const cheatIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = await submitAndAwaitNeedsReview(
      ctx,
      user.userToken,
      buildCheatTrackPayload(nextSlot(ctx), ctx.riskCfg),
    );
    cheatIds.push(id);
  }

  for (const actId of cheatIds) {
    const item = await waitFor<Record<string, unknown>>(
      async () => {
        const r = await api('GET', `${ctx.cfg.adminUrl}/admin-api/reviews?status=open&limit=100`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        if (r.status !== 200) return null;
        const items = unwrapEnvelope(r.body)['items'];
        if (!Array.isArray(items)) return null;
        return (
          items.find(
            (it): it is Record<string, unknown> =>
              Boolean(it && typeof it === 'object' && it['activity_id'] === actId),
          ) ?? null
        );
      },
      90_000,
      `open review item for cheat activity ${actId}`,
    );

    const decRes = await api(
      'POST',
      `${ctx.cfg.adminUrl}/admin-api/reviews/${String(item['assessment_id'])}/decision`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        json: {
          outcome: 'confirmed_suspicious',
          note: 'Confirmed synthetic constant-velocity cheat track in E2E.',
        },
      },
    );
    assertStatus(decRes.status, 200, 'POST /admin-api/reviews/{id}/decision');
  }

  await waitFor(
    async () => {
      const r = await api('GET', `${ctx.cfg.gatewayUrl}/v1/me/level-access`, {
        headers: { Authorization: `Bearer ${user.userToken}` },
      });
      if (r.status !== 200) return null;
      const d = unwrapEnvelope(r.body);
      return d['levels_available'] === false ? d : null;
    },
    90_000,
    'GET /v1/me/level-access levels_available=false',
  );

  // Wait until progression-service has consumed user.levels_blocked.changed before attempting skip
  const blockedLevels = await waitFor<Record<string, unknown>>(
    async () => {
      const lv = await getLevels(ctx, user.userToken);
      const curNum = Number(lv['current_level']);
      const curItem = ((lv['levels'] ?? []) as Array<Record<string, unknown>>).find(
        (l) => Number(l['level']) === curNum,
      );
      if (
        curItem &&
        curItem['can_skip'] === false &&
        curItem['skip_block_reason'] === 'BLOCKED'
      ) {
        return lv;
      }
      return null;
    },
    90_000,
    'CONTRACT MISMATCH: GET /v1/me/level-access returned levels_available=false, but GET /v1/levels never showed current_level can_skip=false with skip_block_reason=BLOCKED',
  );

  const skipBlockedRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/levels/skip`, {
    headers: {
      Authorization: `Bearer ${user.userToken}`,
      'Idempotency-Key': uniqueTag('skip-blocked'),
    },
    json: { from_level: Number(blockedLevels['current_level']), levels: 1 },
  });
  assertStatus(skipBlockedRes.status, 403, 'POST /v1/levels/skip while blocked');
  assertErrorCode(skipBlockedRes.body, 'LEVELS_BLOCKED', 'skip while blocked');

  const unblockRes = await api(
    'POST',
    `${ctx.cfg.adminUrl}/admin-api/users/${user.userId}/unblock-levels`,
    {
      headers: { Authorization: `Bearer ${adminToken}` },
      json: { note: 'Unblocking E2E user after suspicious block verification.' },
    },
  );
  assertStatus(unblockRes.status, 200, 'POST /admin-api/users/{id}/unblock-levels');

  await waitFor(
    async () => {
      const r = await api('GET', `${ctx.cfg.gatewayUrl}/v1/me/level-access`, {
        headers: { Authorization: `Bearer ${user.userToken}` },
      });
      if (r.status !== 200) return null;
      const d = unwrapEnvelope(r.body);
      if (d['levels_available'] !== true) return null;
      const lv = await getLevels(ctx, user.userToken);
      return lv['levels_available'] === true ? d : null;
    },
    90_000,
    'GET /v1/me/level-access and GET /v1/levels levels_available=true after unblock',
  );
}

async function step9Premium(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  const adminToken = await ensureAdminToken(ctx);

  const grantRes = await api(
    'POST',
    `${ctx.cfg.adminUrl}/admin-api/users/${user.userId}/grant-premium`,
    {
      headers: { Authorization: `Bearer ${adminToken}` },
      json: { days: 30, note: 'E2E premium grant verification.' },
    },
  );
  assertStatus(grantRes.status, 200, 'POST /admin-api/users/{id}/grant-premium');

  await waitFor(
    async () => {
      const subRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/subscription`, {
        headers: { Authorization: `Bearer ${user.userToken}` },
      });
      if (subRes.status !== 200) return null;
      const d = unwrapEnvelope(subRes.body);
      return d['premium'] === true ? d : null;
    },
    90_000,
    'GET /v1/subscription premium=true',
  );

  // Refresh token until identity-service has consumed premium.changed and issues premium=true claim
  const refreshed = await waitFor<{ accessToken: string; refreshToken: string }>(
    async () => {
      const refRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/auth/refresh`, {
        json: { refresh_token: ctx.userRefreshToken! },
      });
      if (refRes.status !== 200) {
        throw new Error(`POST /v1/auth/refresh returned HTTP ${refRes.status}`);
      }
      const d = unwrapEnvelope(refRes.body);
      const nextAccess = String(d['access_token'] ?? '');
      const nextRefresh = String(d['refresh_token'] ?? '');
      ctx.userToken = nextAccess;
      ctx.userRefreshToken = nextRefresh;
      const claims = decodeJwtPayload(nextAccess);
      return claims['premium'] === true
        ? { accessToken: nextAccess, refreshToken: nextRefresh }
        : null;
    },
    90_000,
    'refreshed JWT claim premium=true',
  );

  ctx.userToken = refreshed.accessToken;
  ctx.userRefreshToken = refreshed.refreshToken;
}

async function step10GroupRun(ctx: JourneyContext): Promise<void> {
  const host = await ensureUser(ctx);
  const hostName = uniqueTag('Host').slice(0, 20);
  const friendAName = uniqueTag('FrA').slice(0, 20);
  const friendBName = uniqueTag('FrB').slice(0, 20);
  const targetDistanceM = 1; // Smallest valid CreateRoomDto (@Min(1)) distance target

  let phaseStart = Date.now();
  const createRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/rooms`, {
    headers: { Authorization: `Bearer ${host.userToken}` },
    json: { mode: 'distance', target_value: targetDistanceM, slots: 3, host_name: hostName },
  });
  assertStatus(createRes.status, 201, 'POST /v1/rooms');
  const roomData = unwrapEnvelope(createRes.body);
  const roomId = String(roomData['room_id']);
  const code = String(roomData['code']);
  const hostMemberId = String(roomData['member_id']);

  const byCodeRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/rooms/by-code/${code}`);
  assertStatus(byCodeRes.status, 200, 'GET /v1/rooms/by-code/{code}');
  const notice = (unwrapEnvelope(byCodeRes.body)['notice'] ?? {}) as Record<string, unknown>;
  const noticeVersion = String(notice['version'] ?? '1');

  // Friend A: token-less join -> receives guest_token
  const joinARes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/rooms/${code}/join`, {
    json: { name: friendAName, accepted_notice_version: noticeVersion },
  });
  assertStatus(joinARes.status, 200, 'POST /v1/rooms/{code}/join (Friend A guest)');
  const joinAData = unwrapEnvelope(joinARes.body);
  const friendAToken = String(joinAData['guest_token'] ?? '');
  const friendAMemberId = String(joinAData['member_id']);
  if (!friendAToken || joinAData['is_guest'] !== true) {
    throw new Error('Friend A token-less join did not return guest_token and is_guest=true');
  }

  // While slots remain empty (2 of 3), start must be refused with ROOM_NOT_FULL
  const earlyStartRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/rooms/${roomId}/start`, {
    headers: { Authorization: `Bearer ${host.userToken}` },
  });
  assertStatus(earlyStartRes.status, 409, 'POST /v1/rooms/{id}/start (room not full)');
  assertErrorCode(earlyStartRes.body, 'ROOM_NOT_FULL', 'start room before slots filled');

  // Friend B: second signed-in user joins
  const friendB = await signupFreshUser(ctx, { prefix: 'friendb' });
  const joinBRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/rooms/${code}/join`, {
    headers: { Authorization: `Bearer ${friendB.accessToken}` },
    json: { name: friendBName, accepted_notice_version: noticeVersion },
  });
  assertStatus(joinBRes.status, 200, 'POST /v1/rooms/{code}/join (Friend B user)');
  const friendBMemberId = String(unwrapEnvelope(joinBRes.body)['member_id']);

  // Host sets slots to joined count (3) before starting
  const patchRes = await api('PATCH', `${ctx.cfg.gatewayUrl}/v1/rooms/${roomId}`, {
    headers: { Authorization: `Bearer ${host.userToken}` },
    json: { slots: 3 },
  });
  assertStatus(patchRes.status, 200, 'PATCH /v1/rooms/{id}');
  console.log(`  [step 10] phase setup+join: ${Date.now() - phaseStart}ms`);

  let wsHost: WsCollector | null = null;
  let wsFriendA: WsCollector | null = null;
  let wsFriendB: WsCollector | null = null;

  try {
    phaseStart = Date.now();
    [wsHost, wsFriendA, wsFriendB] = await Promise.all([
      connectRoomWs(ctx.cfg.gatewayUrl, roomId, host.userToken),
      connectRoomWs(ctx.cfg.gatewayUrl, roomId, friendAToken),
      connectRoomWs(ctx.cfg.gatewayUrl, roomId, friendB.accessToken),
    ]);

    const members = [
      { name: 'Host', ws: wsHost },
      { name: 'Friend A', ws: wsFriendA },
      { name: 'Friend B', ws: wsFriendB },
    ];

    const lobbyResults = await Promise.allSettled(
      members.map((m) => m.ws.waitForMessage((f) => f['type'] === 'lobby', 15_000, `${m.name} lobby`)),
    );
    const missedLobby = lobbyResults
      .map((r, i) => ({ r, name: members[i].name }))
      .filter((x) => x.r.status === 'rejected')
      .map((x) => x.name);
    if (missedLobby.length > 0) {
      console.error(`  [step 10] missed initial lobby message: ${missedLobby.join(', ')}`);
      throw new Error(`WS client(s) [${missedLobby.join(', ')}] did not receive initial lobby message`);
    }
    console.log(`  [step 10] phase ws-connect+lobby: ${Date.now() - phaseStart}ms`);

    phaseStart = Date.now();
    const startRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/rooms/${roomId}/start`, {
      headers: { Authorization: `Bearer ${host.userToken}` },
    });
    assertStatus(startRes.status, 200, 'POST /v1/rooms/{id}/start');
    const startData = unwrapEnvelope(startRes.body);
    if (startData['live_mode'] !== 'results_only') {
      throw new Error(`Expected live_mode=results_only with guest present, got ${String(startData['live_mode'])}`);
    }

    const countdownSettled = await Promise.allSettled(
      members.map((m) =>
        m.ws.waitForMessage((f) => f['type'] === 'countdown', 20_000, `${m.name} countdown`),
      ),
    );
    const missedCountdown = countdownSettled
      .map((r, i) => ({ r, name: members[i].name }))
      .filter((x) => x.r.status === 'rejected')
      .map((x) => x.name);
    if (missedCountdown.length > 0) {
      console.error(`  [step 10] missed countdown after lobby: ${missedCountdown.join(', ')}`);
      throw new Error(
        `CONTRACT MISMATCH: WS client(s) [${missedCountdown.join(', ')}] received lobby but missed countdown within 20000ms`,
      );
    }

    const [cdHost, cdA, cdB] = countdownSettled.map(
      (r) => (r as PromiseFulfilledResult<Record<string, unknown>>).value,
    );
    const goAt = String(cdHost['go_at']);
    if (String(cdA['go_at']) !== goAt || String(cdB['go_at']) !== goAt) {
      throw new Error(`go_at mismatch across WS clients: ${goAt}, ${String(cdA['go_at'])}, ${String(cdB['go_at'])}`);
    }
    console.log(`  [step 10] phase start+countdown: ${Date.now() - phaseStart}ms`);

    phaseStart = Date.now();
    const goAtMs = Date.parse(goAt);
    const waitMs = Math.max(0, goAtMs - Date.now() + 350);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    console.log(`  [step 10] phase wait-go-at: ${Date.now() - phaseStart}ms`);

    phaseStart = Date.now();
    // Send progress frames at ~8 m/s (never above 12 m/s) until all reach targetDistanceM
    const runners = [
      { ws: wsHost, speedMps: 8.5, dist: 0 },
      { ws: wsFriendA, speedMps: 8.0, dist: 0 },
      { ws: wsFriendB, speedMps: 7.5, dist: 0 },
    ];

    while (runners.some((r) => r.dist < targetDistanceM)) {
      const elapsedS = Math.max(0.35, (Date.now() - goAtMs) / 1000);
      for (const r of runners) {
        if (r.dist < targetDistanceM) {
          r.dist = Math.min(targetDistanceM, Math.max(1, Math.round(elapsedS * r.speedMps)));
          r.ws.sendJson({ type: 'progress', distance_m: r.dist });
        }
      }
      if (runners.some((r) => r.dist < targetDistanceM)) {
        await sleep(2000);
      }
    }

    // Wait briefly so any frames settle, then verify zero standings messages in results_only room
    await sleep(500);
    for (const m of members) {
      if (m.ws.messages.some((f) => f['type'] === 'standings')) {
        throw new Error(`Received standings message on ${m.name} in results_only room`);
      }
    }
    console.log(`  [step 10] phase progress+verify: ${Date.now() - phaseStart}ms`);

    phaseStart = Date.now();
    const finishEntries = [
      { token: host.userToken, memberId: hostMemberId, durationS: 1 },
      { token: friendAToken, memberId: friendAMemberId, durationS: 2 },
      { token: friendB.accessToken, memberId: friendBMemberId, durationS: 3 },
    ];

    for (const entry of finishEntries) {
      const finRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/rooms/${roomId}/finish`, {
        headers: { Authorization: `Bearer ${entry.token}` },
        json: {
          activity_id: `a_race_${roomId}_${entry.memberId}`,
          distance_m: targetDistanceM,
          duration_s: entry.durationS,
        },
      });
      assertStatus(finRes.status, 200, `POST /v1/rooms/{id}/finish (${entry.memberId})`);
    }

    const resultsRes = await api('GET', `${ctx.cfg.gatewayUrl}/v1/rooms/${roomId}/results`, {
      headers: { Authorization: `Bearer ${host.userToken}` },
    });
    assertStatus(resultsRes.status, 200, 'GET /v1/rooms/{id}/results');
    const resultsData = unwrapEnvelope(resultsRes.body);
    const results = resultsData['results'];
    if (!Array.isArray(results) || results.length !== 3) {
      throw new Error(`Expected 3 ranked room results, got ${JSON.stringify(results)}`);
    }
    const hasWinner = results.some(
      (r) => r && typeof r === 'object' && r['rank'] === 1 && r['award'] === 'WINNER',
    );
    if (!hasWinner) {
      throw new Error('Room results missing rank 1 WINNER');
    }
    console.log(`  [step 10] phase finish+results: ${Date.now() - phaseStart}ms`);
  } finally {
    await Promise.all([wsHost?.close(), wsFriendA?.close(), wsFriendB?.close()]);
  }
}

async function step11Share(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  if (!ctx.honestId) {
    const { activityId } = await submitAndAwaitVerified(
      ctx,
      user.userToken,
      buildHonestRunPayload(nextSlot(ctx)),
    );
    ctx.honestId = activityId;
  }

  const createRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/shares`, {
    headers: { Authorization: `Bearer ${user.userToken}` },
    json: {
      kind: 'run',
      ref_id: ctx.honestId,
      include: ['route', 'pace', 'coins'],
      theme: 'default',
    },
  });
  assertStatus(createRes.status, 201, 'POST /v1/shares');
  const shareData = unwrapEnvelope(createRes.body);
  const shareId = String(shareData['share_id'] ?? '');
  const shareUrl = String(shareData['url'] ?? '');
  const match = /\/s\/([^/?#]+)$/.exec(shareUrl);
  if (!shareId || !match) {
    throw new Error(`Unexpected share response: ${JSON.stringify(shareData)}`);
  }
  const shareToken = match[1];

  const pageRes = await api('GET', `${ctx.cfg.gatewayUrl}/s/${shareToken}`);
  assertStatus(pageRes.status, 200, 'GET /s/{token}');
  const lowerHtml = pageRes.rawText.toLowerCase();
  if (!lowerHtml.includes('<html') || lowerHtml.includes('latitude') || lowerHtml.includes('longitude')) {
    throw new Error('Public share HTML invalid or leaked latitude/longitude text');
  }

  const imgFetch = await fetch(`${ctx.cfg.gatewayUrl}/s/${shareToken}/image.png`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (imgFetch.status !== 200) {
    throw new Error(`GET /s/${shareToken}/image.png returned HTTP ${imgFetch.status}`);
  }
  const imgBuf = Buffer.from(await imgFetch.arrayBuffer());
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (imgBuf.length < 8 || !imgBuf.subarray(0, 8).equals(pngSig)) {
    throw new Error('Downloaded share card image does not have a valid PNG signature');
  }

  const delRes = await api('DELETE', `${ctx.cfg.gatewayUrl}/v1/shares/${shareId}`, {
    headers: { Authorization: `Bearer ${user.userToken}` },
  });
  assertStatus(delRes.status, 204, 'DELETE /v1/shares/{id}');

  const pageAfter = await api('GET', `${ctx.cfg.gatewayUrl}/s/${shareToken}`);
  assertStatus(pageAfter.status, 404, 'GET /s/{token} after delete');
  const imgAfter = await api('GET', `${ctx.cfg.gatewayUrl}/s/${shareToken}/image.png`);
  assertStatus(imgAfter.status, 404, 'GET /s/{token}/image.png after delete');
}

async function step12Notifications(): Promise<void> {
  console.log(
    'REMINDER: PUSH_MODE=log; run `dc logs notification-service --tail 50` (docker compose -f docker-compose.dev.yml --env-file .env.dev logs notification-service --tail 50) to inspect deliveries.',
  );
}

async function step13Deletion(ctx: JourneyContext): Promise<void> {
  const user = await ensureUser(ctx);
  if (!ctx.honestId) {
    const { activityId } = await submitAndAwaitVerified(
      ctx,
      user.userToken,
      buildHonestRunPayload(nextSlot(ctx)),
    );
    ctx.honestId = activityId;
  }

  const delRes = await api('DELETE', `${ctx.cfg.gatewayUrl}/v1/me`, {
    headers: { Authorization: `Bearer ${user.userToken}` },
  });
  assertStatus(delRes.status, 202, 'DELETE /v1/me');

  await waitFor(
    async () => {
      const loginRes = await api('POST', `${ctx.cfg.gatewayUrl}/v1/auth/login`, {
        json: {
          provider: 'email',
          email: user.userEmail,
          password: user.userPassword,
        },
      });
      return loginRes.status === 401 ? true : null;
    },
    90_000,
    'deleted user login refusal (401)',
  );

  await waitFor(
    async () => {
      const actIntRes = await api(
        'GET',
        `${ctx.cfg.activityInternalUrl}/internal/activities/${ctx.honestId}`,
        { headers: { 'X-Internal-Token': ctx.cfg.activityInternalToken } },
      );
      if (actIntRes.status !== 404) return null;

      const walIntRes = await api(
        'GET',
        `${ctx.cfg.walletInternalUrl}/internal/wallets/${user.userId}`,
        { headers: { 'X-Internal-Token': ctx.cfg.walletInternalToken } },
      );
      if (walIntRes.status !== 200) return null;
      const w = unwrapEnvelope(walIntRes.body);
      const emptyArrays =
        Array.isArray(w['recent']) &&
        w['recent'].length === 0 &&
        Array.isArray(w['holds']) &&
        w['holds'].length === 0 &&
        Array.isArray(w['tiers']) &&
        w['tiers'].length === 0 &&
        Array.isArray(w['baselines']) &&
        w['baselines'].length === 0;
      return Number(w['balance'] ?? 0) === 0 && Number(w['held'] ?? 0) === 0 && emptyArrays
        ? true
        : null;
    },
    90_000,
    'activity and wallet internal endpoints purged for deleted user',
  );
}

interface StepDef {
  num: number;
  name: string;
  run: (ctx: JourneyContext) => Promise<void>;
}

const STEPS: readonly StepDef[] = [
  { num: 1, name: 'guest', run: step1Guest },
  { num: 2, name: 'honest-run', run: step2HonestRun },
  { num: 3, name: 'cheat-track', run: step3CheatTrack },
  { num: 4, name: 'signup-merge', run: step4GuestSignupMerge },
  { num: 5, name: 'appeal-resolve', run: step5AppealAndResolve },
  { num: 6, name: 'levels', run: step6Levels },
  { num: 7, name: 'skips', run: step7Skips },
  { num: 8, name: 'block-unblock', run: step8BlockAndUnblock },
  { num: 9, name: 'premium', run: step9Premium },
  { num: 10, name: 'group-run', run: step10GroupRun },
  { num: 11, name: 'share', run: step11Share },
  { num: 12, name: 'notifications', run: () => step12Notifications() },
  { num: 13, name: 'deletion', run: step13Deletion },
];

function parseStepFlag(argv: readonly string[]): number | null {
  const idx = argv.indexOf('--step');
  if (idx === -1) return null;
  const raw = argv[idx + 1];
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 13) {
    throw new Error(`Invalid --step value "${String(raw)}": expected integer 1..13`);
  }
  return parsed;
}

function printHelp(): void {
  console.log('Usage: node scripts/e2e-journey.ts [--step N] [--help]');
  console.log('Steps:');
  for (const step of STEPS) {
    console.log(`  ${step.num}. ${step.name}`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  const targetStep = parseStepFlag(argv);
  const ctx: JourneyContext = {
    cfg: loadDevConfig(),
    riskCfg: loadRiskConfig(),
    slotCounter: 0,
  };

  const toRun = targetStep === null ? STEPS : STEPS.filter((s) => s.num === targetStep);
  const totalStart = Date.now();

  for (const step of toRun) {
    const start = Date.now();
    try {
      await step.run(ctx);
      console.log(`STEP ${step.num} OK ${step.name} (${Date.now() - start}ms)`);
    } catch (err: unknown) {
      const elapsed = Date.now() - start;
      console.error(`STEP ${step.num} FAIL ${step.name} (${elapsed}ms)`);
      const req = getLastRequestMeta();
      const resp = getLastResponseMeta();
      if (req) {
        console.error(`Request: ${req.method} ${req.url}${req.bodySummary ? ` body=${req.bodySummary}` : ''}`);
      }
      if (resp) {
        console.error(`Response: status=${resp.status} body=${resp.bodySummary}`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Error: ${msg}`);
      process.exit(1);
    }
  }

  console.log(`SUMMARY: ${toRun.length} step(s) passed in ${Date.now() - totalStart}ms`);
}

main().catch((err: unknown) => {
  console.error(`FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
