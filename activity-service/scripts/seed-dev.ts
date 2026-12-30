import { PrismaClient } from '@prisma/client';
import { DEFAULT_ACTIVITY_TRACKING_CONFIG } from '../src/modules/activities/activity-config.service';

const prisma = new PrismaClient();

async function main() {
  const ownerId = process.env.SEED_USER_ID || 'u_seed_activity_01';
  const now = new Date('2026-12-20T06:00:00.000Z');

  await prisma.activityConfig.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      version: 1,
      config: DEFAULT_ACTIVITY_TRACKING_CONFIG as unknown as object,
    },
    update: {
      config: DEFAULT_ACTIVITY_TRACKING_CONFIG as unknown as object,
    },
  });

  const seeds = [
    {
      id: 'a_seed_run_verified_01',
      client_run_id: 'seed-run-verified-0001',
      activity_type: 'run' as const,
      status: 'verified' as const,
      started_at: new Date(now.getTime() - 4 * 86_400_000),
      ended_at: new Date(now.getTime() - 4 * 86_400_000 + 1500_000),
      duration_s: 1500,
      distance_m: 5000,
      reported_distance_m: 5000,
      avg_pace_s_per_km: 300,
      steps: 4500,
      source: 'gps',
      title: 'Tempo 5K',
      note: 'Cleared level target.',
      estimated_coins: 40,
      route_polyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
      splits: [
        { km_index: 1, split_s: 305 },
        { km_index: 2, split_s: 300 },
        { km_index: 3, split_s: 298 },
        { km_index: 4, split_s: 301 },
        { km_index: 5, split_s: 296 },
      ],
      outcome: { coins_awarded: 40, level_cleared: true, new_level: 3 },
    },
    {
      id: 'a_seed_walk_verified_01',
      client_run_id: 'seed-walk-verified-0001',
      activity_type: 'walk' as const,
      status: 'verified' as const,
      started_at: new Date(now.getTime() - 3 * 86_400_000),
      ended_at: new Date(now.getTime() - 3 * 86_400_000 + 1800_000),
      duration_s: 1800,
      distance_m: 2500,
      reported_distance_m: 2500,
      avg_pace_s_per_km: 720,
      steps: 3200,
      source: 'gps',
      title: 'Evening Walk',
      note: 'Easy recovery walk.',
      estimated_coins: 13,
      route_polyline: '_p~iF~ps|U_ulLnnqC',
      splits: [],
      outcome: { coins_awarded: 13, level_cleared: false, new_level: null },
    },
    {
      id: 'a_seed_tm_sensor_01',
      client_run_id: 'seed-tm-sensor-0001',
      activity_type: 'treadmill' as const,
      status: 'verified' as const,
      started_at: new Date(now.getTime() - 2 * 86_400_000),
      ended_at: new Date(now.getTime() - 2 * 86_400_000 + 1200_000),
      duration_s: 1200,
      distance_m: 3000,
      reported_distance_m: 3000,
      avg_pace_s_per_km: 400,
      steps: 3850,
      source: 'sensor',
      title: 'Indoor Sensor Run',
      note: 'Measured by phone sensor.',
      estimated_coins: 12,
      route_polyline: null,
      splits: [],
      outcome: { coins_awarded: 12, level_cleared: false, new_level: null },
    },
    {
      id: 'a_seed_tm_console_01',
      client_run_id: 'seed-tm-console-0001',
      activity_type: 'treadmill' as const,
      status: 'needs_review' as const,
      started_at: new Date(now.getTime() - 1 * 86_400_000),
      ended_at: new Date(now.getTime() - 1 * 86_400_000 + 1500_000),
      duration_s: 1500,
      distance_m: 4000,
      reported_distance_m: 4000,
      avg_pace_s_per_km: 375,
      steps: 0,
      source: 'console',
      title: 'Console Entry',
      note: 'Entered from treadmill display.',
      estimated_coins: 16,
      route_polyline: null,
      splits: [],
      outcome: null,
    },
    {
      id: 'a_seed_under_review_01',
      client_run_id: 'seed-review-0001',
      activity_type: 'run' as const,
      status: 'needs_review' as const,
      started_at: new Date(now.getTime() - 12 * 3600_000),
      ended_at: new Date(now.getTime() - 12 * 3600_000 + 1200_000),
      duration_s: 1200,
      distance_m: 4500,
      reported_distance_m: 4500,
      avg_pace_s_per_km: 266.7,
      steps: 4100,
      source: 'gps',
      title: 'Flagged Run',
      note: null,
      estimated_coins: 36,
      route_polyline: '_p~iF~ps|U_ulLnnqC',
      splits: [],
      outcome: null,
    },
    {
      id: 'a_seed_rejected_01',
      client_run_id: 'seed-rejected-0001',
      activity_type: 'run' as const,
      status: 'rejected' as const,
      started_at: new Date(now.getTime() - 6 * 3600_000),
      ended_at: new Date(now.getTime() - 6 * 3600_000 + 600_000),
      duration_s: 600,
      distance_m: 4000,
      reported_distance_m: 4000,
      avg_pace_s_per_km: 150,
      steps: 50,
      source: 'gps',
      title: null,
      note: null,
      estimated_coins: 0,
      route_polyline: null,
      splits: [],
      outcome: null,
    },
  ];

  for (const s of seeds) {
    await prisma.activity.upsert({
      where: { id: s.id },
      create: {
        id: s.id,
        owner_id: ownerId,
        owner_type: 'user',
        client_run_id: s.client_run_id,
        payload_hash: '0'.repeat(64),
        activity_type: s.activity_type,
        status: s.status,
        started_at: s.started_at,
        ended_at: s.ended_at,
        duration_s: s.duration_s,
        distance_m: s.distance_m,
        reported_distance_m: s.reported_distance_m,
        avg_pace_s_per_km: s.avg_pace_s_per_km,
        steps: s.steps,
        source: s.source,
        title: s.title,
        note: s.note,
        estimated_coins: s.estimated_coins,
        route_polyline: s.route_polyline,
        splits: s.splits.length > 0 ? { create: s.splits } : undefined,
        outcome: s.outcome ? { create: s.outcome } : undefined,
      },
      update: {
        status: s.status,
        title: s.title,
        note: s.note,
      },
    });
  }

  console.log('Seeded activity_configs and 6 sample activities.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
