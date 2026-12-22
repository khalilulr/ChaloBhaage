import { PrismaClient } from '@prisma/client';
import { addCalendarDays, evaluateStreakState, toZonedDateString } from '../src/domain';

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL environment variable is required to run seed-streaks.ts');
  }

  const prisma = new PrismaClient();
  await prisma.$connect();

  try {
    const now = new Date();

    // 1. User with a 12-day streak, one missed day (yesterday), and 2 freezes
    const user12Id = 'seed_streak_12_user';
    const tz12 = 'Asia/Kolkata';
    const today12 = toZonedDateString(now, tz12);
    const active12: string[] = [];
    for (let i = 13; i >= 2; i--) {
      active12.push(addCalendarDays(today12, -i));
    }

    await prisma.userActivityDay.deleteMany({ where: { user_id: user12Id } });
    await prisma.streakFreezeDay.deleteMany({ where: { user_id: user12Id } });
    for (const day of active12) {
      await prisma.userActivityDay.create({ data: { user_id: user12Id, day } });
    }
    const eval12 = evaluateStreakState({
      activeDays: active12,
      freezeDays: [],
      today: today12,
      timezone: tz12,
      protectWindowDays: 7,
      previousLongestDays: 12,
    });
    await prisma.streak.upsert({
      where: { user_id: user12Id },
      create: {
        user_id: user12Id,
        current_days: eval12.current_streak_days,
        longest_days: Math.max(12, eval12.longest_streak_days),
        last_active_date: eval12.last_active_date,
        freezes_available: 2,
        timezone: tz12,
      },
      update: {
        current_days: eval12.current_streak_days,
        longest_days: Math.max(12, eval12.longest_streak_days),
        last_active_date: eval12.last_active_date,
        freezes_available: 2,
        timezone: tz12,
      },
    });

    // 2. User with 0 streak
    const userZeroId = 'seed_streak_zero_user';
    await prisma.userActivityDay.deleteMany({ where: { user_id: userZeroId } });
    await prisma.streakFreezeDay.deleteMany({ where: { user_id: userZeroId } });
    await prisma.streak.upsert({
      where: { user_id: userZeroId },
      create: {
        user_id: userZeroId,
        current_days: 0,
        longest_days: 0,
        last_active_date: null,
        freezes_available: 1,
        timezone: 'UTC',
      },
      update: {
        current_days: 0,
        longest_days: 0,
        last_active_date: null,
        freezes_available: 1,
        timezone: 'UTC',
      },
    });

    // 3. User with 0 freezes and a missed day (yesterday)
    const userNoFreezeId = 'seed_streak_no_freezes_user';
    const tzNoFreeze = 'America/New_York';
    const todayNoFreeze = toZonedDateString(now, tzNoFreeze);
    const activeNoFreeze = [-5, -4, -3, -2].map((d) => addCalendarDays(todayNoFreeze, d));
    await prisma.userActivityDay.deleteMany({ where: { user_id: userNoFreezeId } });
    await prisma.streakFreezeDay.deleteMany({ where: { user_id: userNoFreezeId } });
    for (const day of activeNoFreeze) {
      await prisma.userActivityDay.create({ data: { user_id: userNoFreezeId, day } });
    }
    const evalNoFreeze = evaluateStreakState({
      activeDays: activeNoFreeze,
      freezeDays: [],
      today: todayNoFreeze,
      timezone: tzNoFreeze,
      protectWindowDays: 7,
      previousLongestDays: 4,
    });
    await prisma.streak.upsert({
      where: { user_id: userNoFreezeId },
      create: {
        user_id: userNoFreezeId,
        current_days: evalNoFreeze.current_streak_days,
        longest_days: Math.max(4, evalNoFreeze.longest_streak_days),
        last_active_date: evalNoFreeze.last_active_date,
        freezes_available: 0,
        timezone: tzNoFreeze,
      },
      update: {
        current_days: evalNoFreeze.current_streak_days,
        longest_days: Math.max(4, evalNoFreeze.longest_streak_days),
        last_active_date: evalNoFreeze.last_active_date,
        freezes_available: 0,
        timezone: tzNoFreeze,
      },
    });

    // 4. Guest account has no progression DB rows by design; GET /v1/streak serves empty calendar for guest tokens.
    console.log(
      JSON.stringify({
        seeded_streaks: {
          user_12_streak_missed_yesterday: {
            user_id: user12Id,
            timezone: tz12,
            freezable_dates: eval12.freezable_dates,
          },
          user_zero_streak: { user_id: userZeroId, timezone: 'UTC' },
          user_zero_freezes_missed: {
            user_id: userNoFreezeId,
            timezone: tzNoFreeze,
            freezable_dates: evalNoFreeze.freezable_dates,
          },
          guest_example_sub: 'seed_streak_guest',
        },
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
