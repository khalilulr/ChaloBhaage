import { PersistenceTestEnv, startPersistenceTestEnv } from './helpers/testcontainers-env';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) {
    collectNodes(child, out);
  }
  return out;
}

describe('Partial Index Verification on 200,000 Activities (Testcontainers Postgres)', () => {
  let env: PersistenceTestEnv;

  beforeAll(async () => {
    env = await startPersistenceTestEnv();

    // Seed 200,000 activities across 2,000 owners cleanly via generate_series
    await env.prisma.$executeRawUnsafe(`
      INSERT INTO "activities" (
        "id", "owner_id", "client_run_id", "payload_hash",
        "activity_type", "status", "started_at", "ended_at",
        "duration_s", "distance_m", "track_ref", "created_at", "deleted_at"
      )
      SELECT
        'a_idx_' || LPAD(i::text, 8, '0'),
        'u_idx_' || (i % 2000),
        'idx-run-' || LPAD(i::text, 8, '0'),
        REPEAT('c', 64),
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
          WHEN i % 1000 = 1 THEN 'tracks/2026/01/a_idx_' || LPAD(i::text, 8, '0') || '.json.gz'
          ELSE NULL
        END,
        NOW() - ((i % 180) || ' days')::interval,
        CASE WHEN i % 50 = 0 THEN NOW() ELSE NULL END
      FROM generate_series(1, 200000) AS s(i)
    `);

    await env.prisma.$executeRawUnsafe('ANALYZE "activities";');
  });

  afterAll(async () => {
    if (env) {
      await env.stop();
    }
  });

  async function explainNodes(sql: string): Promise<PlanNode[]> {
    const rows = await env.prisma.$queryRawUnsafe<
      Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>
    >(`EXPLAIN (FORMAT JSON) ${sql}`);
    return collectNodes(rows[0]['QUERY PLAN'][0].Plan);
  }

  it('uses partial index activities_owner_started (and no Seq Scan) for owner history query', async () => {
    const nodes = await explainNodes(`
      SELECT * FROM "activities"
      WHERE "owner_id" = 'u_idx_42' AND "deleted_at" IS NULL
      ORDER BY "started_at" DESC, "id" DESC
      LIMIT 20
    `);

    const seqScans = nodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'activities',
    );
    expect(seqScans).toHaveLength(0);
    expect(nodes.some((n) => n['Index Name'] === 'activities_owner_started')).toBe(true);
  });

  it('uses partial index activities_pending (and no Seq Scan) for pending reaper query', async () => {
    const nodes = await explainNodes(`
      SELECT * FROM "activities"
      WHERE "status" = 'pending'::"ActivityStatus"
        AND "created_at" < NOW() - INTERVAL '15 minutes'
      ORDER BY "created_at" ASC
      LIMIT 100
    `);

    const seqScans = nodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'activities',
    );
    expect(seqScans).toHaveLength(0);
    expect(nodes.some((n) => n['Index Name'] === 'activities_pending')).toBe(true);
  });

  it('uses partial index activities_track_retention (and no Seq Scan) for track retention query', async () => {
    const nodes = await explainNodes(`
      SELECT * FROM "activities"
      WHERE "track_ref" IS NOT NULL
        AND "created_at" < NOW() - INTERVAL '90 days'
      ORDER BY "created_at" ASC
      LIMIT 100
    `);

    const seqScans = nodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'activities',
    );
    expect(seqScans).toHaveLength(0);
    expect(nodes.some((n) => n['Index Name'] === 'activities_track_retention')).toBe(true);
  });
});
