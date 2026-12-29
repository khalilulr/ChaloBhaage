/**
 * Seed fixture helper for multi-scope area ranks & leaderboards across:
 * - 2 countries: IN, US
 * - 2 states: Karnataka (IN), Maharashtra (IN) + California (US)
 * - 2+ cities: Bengaluru (Karnataka, IN), Mysuru (Karnataka, IN), Pune (Maharashtra, IN), San Jose (California, US)
 * - Mixed consent (enabled vs disabled), verified runs/walks, flagged/blocked users, and unrated users.
 *
 * Usage:
 *   DATABASE_URL="postgresql://progression:progression_pass@localhost:5432/progression_db" \
 *   npx ts-node scripts/seed-area-ranks.ts
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

export interface SeedFixtureUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  consentEnabled: boolean;
  area: { city: string; state: string; country: string } | null;
  runRating: number | null;
  walkRating: number | null;
  verifiedRuns: number;
  verifiedWalks: number;
  best10kRunS: number | null;
  blocked: boolean;
  previousCityRank?: number;
}

export const AREA_RANK_SEED_USERS: SeedFixtureUser[] = [
  {
    userId: 'u_seed_blr_1',
    displayName: 'Aarav_BLR',
    avatarUrl: 'https://cdn.chalobhaage.in/avatars/aarav.png',
    consentEnabled: true,
    area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' },
    runRating: 1620,
    walkRating: 1320,
    verifiedRuns: 14,
    verifiedWalks: 5,
    best10kRunS: 2740,
    blocked: false,
    previousCityRank: 2,
  },
  {
    userId: 'u_seed_blr_2',
    displayName: 'Riya_BLR',
    avatarUrl: null,
    consentEnabled: true,
    area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' },
    runRating: 1510,
    walkRating: 1290,
    verifiedRuns: 9,
    verifiedWalks: 4,
    best10kRunS: 2890,
    blocked: false,
    previousCityRank: 1,
  },
  {
    userId: 'u_seed_mys_1',
    displayName: 'Kabir_MYS',
    avatarUrl: null,
    consentEnabled: true,
    area: { city: 'Mysuru', state: 'Karnataka', country: 'IN' },
    runRating: 1680,
    walkRating: 1350,
    verifiedRuns: 18,
    verifiedWalks: 7,
    best10kRunS: 2610,
    blocked: false,
    previousCityRank: 1,
  },
  {
    userId: 'u_seed_pun_1',
    displayName: 'Meera_PUN',
    avatarUrl: 'https://cdn.chalobhaage.in/avatars/meera.png',
    consentEnabled: true,
    area: { city: 'Pune', state: 'Maharashtra', country: 'IN' },
    runRating: 1580,
    walkRating: 1410,
    verifiedRuns: 11,
    verifiedWalks: 8,
    best10kRunS: 2810,
    blocked: false,
    previousCityRank: 1,
  },
  {
    userId: 'u_seed_sjc_1',
    displayName: 'Liam_US',
    avatarUrl: null,
    consentEnabled: true,
    area: { city: 'San Jose', state: 'California', country: 'US' },
    runRating: 1710,
    walkRating: 1260,
    verifiedRuns: 20,
    verifiedWalks: 2,
    best10kRunS: 2520,
    blocked: false,
    previousCityRank: 1,
  },
  {
    userId: 'u_seed_optout',
    displayName: 'Private_Runner',
    avatarUrl: null,
    consentEnabled: false,
    area: null,
    runRating: 1850,
    walkRating: 1500,
    verifiedRuns: 22,
    verifiedWalks: 10,
    best10kRunS: 2450,
    blocked: false,
  },
  {
    userId: 'u_seed_flagged',
    displayName: 'Flagged_Runner',
    avatarUrl: null,
    consentEnabled: true,
    area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' },
    runRating: 2100,
    walkRating: 1900,
    verifiedRuns: 3,
    verifiedWalks: 1,
    best10kRunS: 1900,
    blocked: true,
  },
  {
    userId: 'u_seed_unrated',
    displayName: 'New_Runner',
    avatarUrl: null,
    consentEnabled: true,
    area: { city: 'Bengaluru', state: 'Karnataka', country: 'IN' },
    runRating: null,
    walkRating: null,
    verifiedRuns: 0,
    verifiedWalks: 0,
    best10kRunS: null,
    blocked: false,
  },
];

export async function seedAreaRanksFixtures(prisma: PrismaClient, now = new Date()): Promise<void> {
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);

  for (const u of AREA_RANK_SEED_USERS) {
    await prisma.userArea.upsert({
      where: { user_id: u.userId },
      create: {
        user_id: u.userId,
        consent_enabled: u.consentEnabled,
        city: u.area?.city ?? null,
        state: u.area?.state ?? null,
        country: u.area?.country ?? null,
        display_name: u.displayName,
        avatar_url: u.avatarUrl,
        area_updated_at: u.area ? now : null,
        updated_at: now,
      },
      update: {
        consent_enabled: u.consentEnabled,
        city: u.area?.city ?? null,
        state: u.area?.state ?? null,
        country: u.area?.country ?? null,
        display_name: u.displayName,
        avatar_url: u.avatarUrl,
        area_updated_at: u.area ? now : null,
        updated_at: now,
      },
    });

    await prisma.userStats.upsert({
      where: { user_id: u.userId },
      create: {
        user_id: u.userId,
        runs: u.verifiedRuns,
        walks: u.verifiedWalks,
        total_km: u.verifiedRuns * 6.5,
        longest_run_m: u.best10kRunS ? 10500 : u.verifiedRuns > 0 ? 5000 : 0,
        best_km_s: u.verifiedRuns > 0 ? 265 : null,
        best_10k_s: u.best10kRunS,
        best_10k_achieved_at: u.best10kRunS ? now : null,
        updated_at: now,
      },
      update: {
        runs: u.verifiedRuns,
        walks: u.verifiedWalks,
        best_10k_s: u.best10kRunS,
        updated_at: now,
      },
    });

    await prisma.levelsBlockCache.upsert({
      where: { user_id: u.userId },
      create: {
        user_id: u.userId,
        blocked: u.blocked,
        blocked_until: null,
        occurred_at: now,
        updated_at: now,
      },
      update: {
        blocked: u.blocked,
        occurred_at: now,
        updated_at: now,
      },
    });

    if (u.runRating !== null) {
      await prisma.rating.upsert({
        where: { user_id_type: { user_id: u.userId, type: 'run' } },
        create: {
          user_id: u.userId,
          type: 'run',
          rating: u.runRating,
          tier: u.runRating >= 1500 ? 'expert' : 'specialist',
          achieved_at: now,
          updated_at: now,
        },
        update: {
          rating: u.runRating,
          tier: u.runRating >= 1500 ? 'expert' : 'specialist',
          updated_at: now,
        },
      });
    }

    if (u.walkRating !== null) {
      await prisma.rating.upsert({
        where: { user_id_type: { user_id: u.userId, type: 'walk' } },
        create: {
          user_id: u.userId,
          type: 'walk',
          rating: u.walkRating,
          tier: 'specialist',
          achieved_at: now,
          updated_at: now,
        },
        update: {
          rating: u.walkRating,
          tier: 'specialist',
          updated_at: now,
        },
      });
    }

    // Clear old rankings for user and rebuild eligible ones
    await prisma.leaderboardRanking.deleteMany({ where: { user_id: u.userId } });
    if (u.blocked) continue;

    if (u.verifiedRuns > 0 && u.runRating !== null) {
      const tier = u.runRating >= 1500 ? 'expert' : 'specialist';
      await prisma.leaderboardRanking.create({
        data: {
          mode: 'run',
          scope: 'global',
          scope_key: 'global',
          user_id: u.userId,
          elo: u.runRating,
          sort_score: u.runRating,
          metric_value: null,
          tier,
          achieved_at: now,
        },
      });

      if (u.best10kRunS) {
        await prisma.leaderboardRanking.create({
          data: {
            mode: 'run',
            scope: 'distance_10k',
            scope_key: '10k',
            user_id: u.userId,
            elo: u.runRating,
            sort_score: -u.best10kRunS,
            metric_value: u.best10kRunS,
            tier,
            achieved_at: now,
          },
        });
      }

      if (u.consentEnabled && u.area) {
        const cityKey = `${u.area.country}:${u.area.state.toLowerCase()}:${u.area.city.toLowerCase()}`;
        const stateKey = `${u.area.country}:${u.area.state.toLowerCase()}`;
        const countryKey = u.area.country;
        for (const [scope, scopeKey] of [
          ['city', cityKey],
          ['state', stateKey],
          ['country', countryKey],
        ] as const) {
          await prisma.leaderboardRanking.create({
            data: {
              mode: 'run',
              scope,
              scope_key: scopeKey,
              user_id: u.userId,
              elo: u.runRating,
              sort_score: u.runRating,
              metric_value: null,
              tier,
              achieved_at: now,
            },
          });
        }

        if (u.previousCityRank !== undefined) {
          await prisma.areaRankSnapshot.upsert({
            where: {
              user_id_mode_scope_scope_key_snapshot_date: {
                user_id: u.userId,
                mode: 'run',
                scope: 'city',
                scope_key: cityKey,
                snapshot_date: yesterday,
              },
            },
            create: {
              user_id: u.userId,
              mode: 'run',
              scope: 'city',
              scope_key: cityKey,
              rank: u.previousCityRank,
              total: 2,
              snapshot_date: yesterday,
            },
            update: {
              rank: u.previousCityRank,
              total: 2,
            },
          });
        }
      }
    }
  }
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    await seedAreaRanksFixtures(prisma);
    console.log(`Seeded ${AREA_RANK_SEED_USERS.length} area-ranks fixture users.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
