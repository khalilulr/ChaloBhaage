import { PrismaClient } from '@prisma/client';

/**
 * Seeds synthetic activities across 2,000 owners for index/performance validation.
 * Usage:
 *   SEED_COUNT=1000000 DATABASE_URL=... npm run seed:activities
 */
async function main(): Promise<void> {
  const totalRows = Number(process.env['SEED_COUNT'] ?? 1_000_000);
  const batchSize = 100_000;
  const prisma = new PrismaClient();

  await prisma.$connect();
  console.log(`Seeding ${totalRows.toLocaleString()} activities...`);

  try {
    for (let offset = 0; offset < totalRows; offset += batchSize) {
      const count = Math.min(batchSize, totalRows - offset);
      const start = offset + 1;
      const end = offset + count;

      await prisma.$executeRawUnsafe(
        `
        INSERT INTO "activities" (
          "id", "owner_id", "client_run_id", "payload_hash",
          "activity_type", "status", "started_at", "ended_at",
          "duration_s", "distance_m", "track_ref", "created_at", "deleted_at"
        )
        SELECT
          'a_seed_' || LPAD(i::text, 10, '0'),
          'u_seed_' || (i % 2000),
          'seed-run-' || LPAD(i::text, 10, '0'),
          REPEAT('a', 64),
          CASE (i % 3)
            WHEN 0 THEN 'run'::"ActivityType"
            WHEN 1 THEN 'walk'::"ActivityType"
            ELSE 'treadmill'::"ActivityType"
          END,
          CASE
            WHEN i % 1000 = 0 THEN 'pending'::"ActivityStatus"
            WHEN i % 500 = 0 THEN 'needs_review'::"ActivityStatus"
            ELSE 'verified'::"ActivityStatus"
          END,
          NOW() - ((i % 365) || ' days')::interval - ((i % 86400) || ' seconds')::interval,
          NOW() - ((i % 365) || ' days')::interval,
          1800,
          5000,
          CASE
            WHEN i % 1000 = 1 THEN 'tracks/2026/01/a_seed_' || LPAD(i::text, 10, '0') || '.json.gz'
            ELSE NULL
          END,
          NOW() - ((i % 180) || ' days')::interval,
          CASE WHEN i % 50 = 0 THEN NOW() ELSE NULL END
        FROM generate_series($1::bigint, $2::bigint) AS s(i)
        ON CONFLICT ("id") DO NOTHING
        `,
        start,
        end,
      );

      console.log(`Inserted up to row ${end.toLocaleString()} / ${totalRows.toLocaleString()}`);
    }

    await prisma.$executeRawUnsafe('ANALYZE "activities";');
    console.log('Done. ANALYZE "activities" complete.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
