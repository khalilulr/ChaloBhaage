import { Prisma, PrismaClient } from '@prisma/client';

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL environment variable is required to run wallet seed-dev.ts');
  }

  const prisma = new PrismaClient();
  await prisma.$connect();

  try {
    // 1. Ensure extra catalogue items exist (Pro-only, additional route color, expired window)
    const extraItems = [
      {
        id: 'theme_midnight',
        name: 'Midnight Pro',
        description: 'Deep midnight gradient theme for Pro runners.',
        category: 'card_theme',
        price: 200,
        is_consumable: false,
        max_owned: 1,
        is_pro_only: true,
        is_active: true,
        sort_order: 15,
        preview: { icon_key: 'card_theme_midnight', colors: ['#0F172A', '#6366F1'] },
        available_from: null,
        available_to: null,
      },
      {
        id: 'route_neon',
        name: 'Neon Cyan',
        description: 'High-contrast cyan stroke for activity routes.',
        category: 'route_color',
        price: 120,
        is_consumable: false,
        max_owned: 1,
        is_pro_only: false,
        is_active: true,
        sort_order: 25,
        preview: { icon_key: 'route_color_neon', colors: ['#22D3EE'] },
        available_from: null,
        available_to: null,
      },
      {
        id: 'promo_spring_expired',
        name: 'Spring Archive',
        description: 'Limited-time seasonal theme whose window has ended.',
        category: 'card_theme',
        price: 90,
        is_consumable: false,
        max_owned: 1,
        is_pro_only: false,
        is_active: true,
        sort_order: 40,
        preview: { icon_key: 'card_theme_spring', colors: ['#10B981', '#FDE047'] },
        available_from: new Date('2025-01-01T00:00:00.000Z'),
        available_to: new Date('2025-02-01T00:00:00.000Z'),
      },
    ];

    for (const item of extraItems) {
      await prisma.shopItem.upsert({
        where: { id: item.id },
        create: item,
        update: {
          name: item.name,
          description: item.description,
          category: item.category,
          price: item.price,
          is_consumable: item.is_consumable,
          max_owned: item.max_owned,
          is_pro_only: item.is_pro_only,
          is_active: item.is_active,
          sort_order: item.sort_order,
          preview: item.preview,
          available_from: item.available_from,
          available_to: item.available_to,
        },
      });
    }

    const seedLedger = async (entry: {
      id: string;
      owner_id: string;
      owner_type: 'user' | 'guest';
      delta: number;
      reason: string;
      ref_id: string | null;
      idempotency_key: string;
      meta?: Record<string, unknown>;
      status?: 'held' | 'released' | 'reversed';
      status_id?: string;
      status_reason?: string;
    }) => {
      await prisma.$executeRaw`
        INSERT INTO "ledger" ("id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta")
        VALUES (
          ${entry.id},
          ${entry.owner_id},
          ${entry.owner_type},
          ${entry.delta},
          ${entry.reason},
          ${entry.ref_id},
          ${entry.idempotency_key},
          ${JSON.stringify(entry.meta ?? {})}::jsonb
        )
        ON CONFLICT ("idempotency_key") DO NOTHING
      `;
      if (entry.status && entry.status_id) {
        await prisma.$executeRaw`
          INSERT INTO "ledger_status_history" ("id", "ledger_id", "status", "reason")
          VALUES (${entry.status_id}, ${entry.id}, ${entry.status}, ${entry.status_reason ?? null})
          ON CONFLICT ("id") DO NOTHING
        `;
      }
    };

    // 2. Pro user: mixed ledger types + held run + reversed rejected run + owned/equipped + streak freezes
    const proId = 'seed_user_pro';
    await seedLedger({
      id: 'l_seed_pro_adj',
      owner_id: proId,
      owner_type: 'user',
      delta: 600,
      reason: 'adjustment',
      ref_id: 'adj_seed_1',
      idempotency_key: 'seed:pro:adj',
    });
    await seedLedger({
      id: 'l_seed_pro_run',
      owner_id: proId,
      owner_type: 'user',
      delta: 48,
      reason: 'run_verified',
      ref_id: 'act_seed_pro_1',
      idempotency_key: 'seed:pro:run',
      status: 'released',
      status_id: 'lsh_seed_pro_run_rel',
      status_reason: 'appeal_overturned',
    });
    await seedLedger({
      id: 'l_seed_pro_lvl',
      owner_id: proId,
      owner_type: 'user',
      delta: 100,
      reason: 'level_clear',
      ref_id: 'level:4',
      idempotency_key: 'seed:pro:lvl',
      meta: { level: 4 },
    });
    await seedLedger({
      id: 'l_seed_pro_skip',
      owner_id: proId,
      owner_type: 'user',
      delta: -50,
      reason: 'level_skip',
      ref_id: 'level:3',
      idempotency_key: 'seed:pro:skip',
      meta: { to_level: 3 },
    });
    await seedLedger({
      id: 'l_seed_pro_ref',
      owner_id: proId,
      owner_type: 'user',
      delta: 50,
      reason: 'refund',
      ref_id: 'l_seed_pro_skip',
      idempotency_key: 'seed:pro:ref',
    });
    await seedLedger({
      id: 'l_seed_pro_buy_mid',
      owner_id: proId,
      owner_type: 'user',
      delta: -200,
      reason: 'shop_purchase',
      ref_id: 'pu_seed_pro_mid',
      idempotency_key: 'seed:pro:buy_mid',
      meta: { item_id: 'theme_midnight', item_name: 'Midnight Pro' },
    });
    await seedLedger({
      id: 'l_seed_pro_buy_sf1',
      owner_id: proId,
      owner_type: 'user',
      delta: -100,
      reason: 'streak_freeze',
      ref_id: 'pu_seed_pro_sf1',
      idempotency_key: 'seed:pro:buy_sf1',
      meta: { item_id: 'streak_freeze', item_name: 'Streak freeze' },
    });
    await seedLedger({
      id: 'l_seed_pro_buy_sf2',
      owner_id: proId,
      owner_type: 'user',
      delta: -100,
      reason: 'streak_freeze',
      ref_id: 'pu_seed_pro_sf2',
      idempotency_key: 'seed:pro:buy_sf2',
      meta: { item_id: 'streak_freeze', item_name: 'Streak freeze' },
    });
    // Held coins (42, not in balance)
    await seedLedger({
      id: 'l_seed_pro_held',
      owner_id: proId,
      owner_type: 'user',
      delta: 42,
      reason: 'run_verified',
      ref_id: 'act_seed_pro_held',
      idempotency_key: 'act:act_seed_pro_held',
      status: 'held',
      status_id: 'lsh_seed_pro_held',
      status_reason: 'activity_flagged',
    });
    await prisma.hold.upsert({
      where: { activity_id: 'act_seed_pro_held' },
      create: {
        id: 'h_seed_pro_held',
        owner_id: proId,
        owner_type: 'user',
        activity_id: 'act_seed_pro_held',
        activity_type: 'run',
        amount: 42,
        state: 'held',
        ledger_id: 'l_seed_pro_held',
      },
      update: {},
    });
    // Rejected run reversal (55, visible in ledger as reversed, not in balance)
    await seedLedger({
      id: 'l_seed_pro_rev',
      owner_id: proId,
      owner_type: 'user',
      delta: 55,
      reason: 'run_verified',
      ref_id: 'act_seed_pro_rev',
      idempotency_key: 'act:act_seed_pro_rev',
      status: 'reversed',
      status_id: 'lsh_seed_pro_rev',
      status_reason: 'appeal_upheld',
    });
    await prisma.hold.upsert({
      where: { activity_id: 'act_seed_pro_rev' },
      create: {
        id: 'h_seed_pro_rev',
        owner_id: proId,
        owner_type: 'user',
        activity_id: 'act_seed_pro_rev',
        activity_type: 'run',
        amount: 55,
        state: 'forfeited',
        resolution: 'appeal_upheld',
        resolved_at: new Date(),
        ledger_id: 'l_seed_pro_rev',
      },
      update: {},
    });
    // Spendable sum: 600 + 48 + 100 - 50 + 50 - 200 - 100 - 100 = 348
    await prisma.balance.upsert({
      where: { owner_id: proId },
      create: { owner_id: proId, balance: 348 },
      update: { balance: 348 },
    });

    await prisma.purchase.upsert({
      where: { idempotency_key: 'seed:pro:buy_mid' },
      create: {
        id: 'pu_seed_pro_mid',
        owner_id: proId,
        item_id: 'theme_midnight',
        item_type: 'card_theme',
        price: 200,
        ledger_id: 'l_seed_pro_buy_mid',
        idempotency_key: 'seed:pro:buy_mid',
      },
      update: {},
    });
    await prisma.purchase.upsert({
      where: { idempotency_key: 'seed:pro:buy_sf1' },
      create: {
        id: 'pu_seed_pro_sf1',
        owner_id: proId,
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
        price: 100,
        ledger_id: 'l_seed_pro_buy_sf1',
        idempotency_key: 'seed:pro:buy_sf1',
      },
      update: {},
    });
    await prisma.purchase.upsert({
      where: { idempotency_key: 'seed:pro:buy_sf2' },
      create: {
        id: 'pu_seed_pro_sf2',
        owner_id: proId,
        item_id: 'streak_freeze',
        item_type: 'streak_freeze',
        price: 100,
        ledger_id: 'l_seed_pro_buy_sf2',
        idempotency_key: 'seed:pro:buy_sf2',
      },
      update: {},
    });
    await prisma.consumableUsage.upsert({
      where: { idempotency_key: 'seed:pro:use_sf1' },
      create: {
        id: 'cu_seed_pro_1',
        owner_id: proId,
        item_id: 'streak_freeze',
        quantity: 1,
        ref_id: '2026-12-17',
        idempotency_key: 'seed:pro:use_sf1',
        reason: 'streak_freeze_applied',
      },
      update: {},
    });
    await prisma.userEquipped.upsert({
      where: { user_id_category: { user_id: proId, category: 'card_theme' } },
      create: { user_id: proId, category: 'card_theme', item_id: 'theme_midnight' },
      update: { item_id: 'theme_midnight' },
    });

    // 3. Non-Pro user with owned + equipped item
    const stdId = 'seed_user_standard';
    await seedLedger({
      id: 'l_seed_std_run',
      owner_id: stdId,
      owner_type: 'user',
      delta: 200,
      reason: 'run_verified',
      ref_id: 'act_seed_std_1',
      idempotency_key: 'seed:std:run',
    });
    await seedLedger({
      id: 'l_seed_std_buy_amb',
      owner_id: stdId,
      owner_type: 'user',
      delta: -60,
      reason: 'shop_purchase',
      ref_id: 'pu_seed_std_amb',
      idempotency_key: 'seed:std:buy_amb',
      meta: { item_id: 'route_amber', item_name: 'Amber' },
    });
    await prisma.balance.upsert({
      where: { owner_id: stdId },
      create: { owner_id: stdId, balance: 140 },
      update: { balance: 140 },
    });
    await prisma.purchase.upsert({
      where: { idempotency_key: 'seed:std:buy_amb' },
      create: {
        id: 'pu_seed_std_amb',
        owner_id: stdId,
        item_id: 'route_amber',
        item_type: 'route_color',
        price: 60,
        ledger_id: 'l_seed_std_buy_amb',
        idempotency_key: 'seed:std:buy_amb',
      },
      update: {},
    });
    await prisma.userEquipped.upsert({
      where: { user_id_category: { user_id: stdId, category: 'route_color' } },
      create: { user_id: stdId, category: 'route_color', item_id: 'route_amber' },
      update: { item_id: 'route_amber' },
    });

    // 4. Guest user with small balance + held entry
    const guestId = 'seed_guest_1';
    await seedLedger({
      id: 'l_seed_gst_run',
      owner_id: guestId,
      owner_type: 'guest',
      delta: 32,
      reason: 'walk_verified',
      ref_id: 'act_seed_gst_1',
      idempotency_key: 'seed:gst:walk',
    });
    await seedLedger({
      id: 'l_seed_gst_held',
      owner_id: guestId,
      owner_type: 'guest',
      delta: 25,
      reason: 'run_verified',
      ref_id: 'act_seed_gst_held',
      idempotency_key: 'act:act_seed_gst_held',
      status: 'held',
      status_id: 'lsh_seed_gst_held',
      status_reason: 'activity_flagged',
    });
    await prisma.hold.upsert({
      where: { activity_id: 'act_seed_gst_held' },
      create: {
        id: 'h_seed_gst_held',
        owner_id: guestId,
        owner_type: 'guest',
        activity_id: 'act_seed_gst_held',
        activity_type: 'run',
        amount: 25,
        state: 'held',
        ledger_id: 'l_seed_gst_held',
      },
      update: {},
    });
    await prisma.balance.upsert({
      where: { owner_id: guestId },
      create: { owner_id: guestId, balance: 32 },
      update: { balance: 32 },
    });

    console.log(
      JSON.stringify({
        seeded: {
          shop_items: ['theme_midnight', 'route_neon', 'promo_spring_expired'],
          users: [proId, stdId],
          guests: [guestId],
        },
      } as Prisma.InputJsonValue),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
