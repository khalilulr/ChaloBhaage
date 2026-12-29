/**
 * Development seed script for share-service:
 * Seeds share_configs, share_themes (free 'chalk' + owned/unowned shop-backed themes 'dusk' and 'aurora'),
 * and a sample run card, race card, and revoked card for development/testing.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... npx ts-node scripts/seed-dev.ts
 */
import { Prisma, PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();
  const ownerId = 'u_seed_share_01';

  await prisma.shareConfig.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      route_trim_m: 150,
      route_jitter_ratio: 0.03,
      route_max_points: 48,
      expires_after_days: null,
      toggles: {
        route: { default: true },
        pace: { default: true },
        coins: { default: true },
        podium: { default: false },
      },
      card_width: 1080,
      card_height: 1350,
    },
    update: {},
  });

  await prisma.shareTheme.upsert({
    where: { id: 'chalk' },
    create: {
      id: 'chalk',
      name: 'Chalk',
      shop_item_id: null,
      sort_order: 10,
      is_active: true,
      colors: {
        background: '#F1EDE4',
        surface: '#E6E0D3',
        border: '#CFC7B6',
        text: '#17191B',
        muted_text: '#5A5E63',
        accent: '#FF5B1F',
        route_stroke: '#000000',
      },
    },
    update: {},
  });

  await prisma.shareTheme.upsert({
    where: { id: 'dusk' },
    create: {
      id: 'dusk',
      name: 'Dusk',
      shop_item_id: 'theme_dusk',
      sort_order: 20,
      is_active: true,
      colors: {
        background: '#1F1435',
        surface: '#2D1B4E',
        border: '#4C3575',
        text: '#FFF7ED',
        muted_text: '#D6C7F0',
        accent: '#F97316',
        route_stroke: '#FB923C',
      },
    },
    update: {},
  });

  await prisma.shareTheme.upsert({
    where: { id: 'aurora' },
    create: {
      id: 'aurora',
      name: 'Aurora',
      shop_item_id: 'theme_aurora',
      sort_order: 30,
      is_active: true,
      colors: {
        background: '#052E16',
        surface: '#064E3B',
        border: '#047857',
        text: '#ECFDF5',
        muted_text: '#A7F3D0',
        accent: '#34D399',
        route_stroke: '#6EE7B7',
      },
    },
    update: {},
  });

  const samplePoints = [
    [0.14, 0.82],
    [0.32, 0.61],
    [0.54, 0.44],
    [0.78, 0.21],
  ];

  // Active run card (owned theme 'dusk')
  await prisma.share.upsert({
    where: { id: 'sh_seed_run_01' },
    create: {
      id: 'sh_seed_run_01',
      token: 'SeedRun001',
      owner_id: ownerId,
      kind: 'run',
      ref_id: 'a_seed_verified_01',
      include: ['route', 'pace', 'coins'],
      theme: 'dusk',
      theme_id: 'dusk',
      theme_colors: {
        background: '#1F1435',
        surface: '#2D1B4E',
        border: '#4C3575',
        text: '#FFF7ED',
        muted_text: '#D6C7F0',
        accent: '#F97316',
        route_stroke: '#FB923C',
      } as Prisma.InputJsonValue,
      options: { route: true, pace: true, coins: true, podium: false } as Prisma.InputJsonValue,
      status: 'active',
      title: 'Morning 5K Run',
      date_label: '2026-12-10',
      distance_label: '5.12 KM',
      route_preview: { points: samplePoints } as Prisma.InputJsonValue,
      image_key: 'cards/2026/12/sh_seed_run_01.png',
    },
    update: {},
  });

  // Active race card (free theme 'chalk')
  await prisma.share.upsert({
    where: { id: 'sh_seed_race_01' },
    create: {
      id: 'sh_seed_race_01',
      token: 'SeedRace01',
      owner_id: ownerId,
      kind: 'race',
      ref_id: 'rm_seed_finished_01',
      include: ['route', 'pace', 'podium'],
      theme: 'chalk',
      theme_id: 'chalk',
      theme_colors: {
        background: '#F1EDE4',
        surface: '#E6E0D3',
        border: '#CFC7B6',
        text: '#17191B',
        muted_text: '#5A5E63',
        accent: '#FF5B1F',
        route_stroke: '#000000',
      } as Prisma.InputJsonValue,
      options: { route: true, pace: true, coins: false, podium: true } as Prisma.InputJsonValue,
      status: 'active',
      title: 'Weekend 5K Race',
      date_label: '2026-12-11',
      distance_label: '5.00 KM',
      route_preview: { points: samplePoints } as Prisma.InputJsonValue,
      image_key: 'cards/2026/12/sh_seed_race_01.png',
    },
    update: {},
  });

  // Revoked card
  await prisma.share.upsert({
    where: { id: 'sh_seed_revoked_01' },
    create: {
      id: 'sh_seed_revoked_01',
      token: 'SeedRev001',
      owner_id: ownerId,
      kind: 'run',
      ref_id: 'a_seed_verified_02',
      include: ['route', 'pace'],
      theme: 'chalk',
      theme_id: 'chalk',
      theme_colors: {
        background: '#F1EDE4',
        surface: '#E6E0D3',
        border: '#CFC7B6',
        text: '#17191B',
        muted_text: '#5A5E63',
        accent: '#FF5B1F',
        route_stroke: '#000000',
      } as Prisma.InputJsonValue,
      options: { route: true, pace: true, coins: false, podium: false } as Prisma.InputJsonValue,
      status: 'revoked',
      revoked_at: new Date('2026-12-12T10:00:00.000Z'),
      title: 'Revoked Run Card',
      date_label: '2026-12-09',
      distance_label: '3.20 KM',
      route_preview: { points: samplePoints } as Prisma.InputJsonValue,
      image_key: 'cards/2026/12/sh_seed_revoked_01.png',
    },
    update: {},
  });

  await prisma.$disconnect();
  // Seeded unverified activity reference for eligibility testing: a_seed_unverified_01
  console.log('Seeded share_configs, share_themes (chalk, dusk, aurora), and 3 share cards.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
