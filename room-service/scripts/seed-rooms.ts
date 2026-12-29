/**
 * Seed script for Race Arena Hub, Create Room, and Race Lobby testing:
 * - User `u_seed_recent` with 3 recent finished rooms (`can_rematch: true`)
 * - Rooms across all statuses: `lobby`, `countdown`, `live`, `finished`, `cancelled`
 * - A full `lobby` room (`can_start: true`)
 * - A `lobby` room containing a guest (`live_positions_mode: 'results_only'`)
 *
 * Usage:
 *   DATABASE_URL=postgresql://room:room_pass@localhost:5439/room_db npx ts-node scripts/seed-rooms.ts
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { buildRoomTitle, ROOM_PALETTE } from '../src/domain';

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  const now = new Date();
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const ahead = (seconds: number) => new Date(now.getTime() + seconds * 1_000);

  // Clean previous seed records idempotently
  await prisma.room.deleteMany({
    where: { id: { startsWith: 'rm_seed_' } },
  });

  // 1. User with 3 recent finished rooms (rematch candidates)
  const recentDefs = [
    {
      id: 'rm_seed_fin_1',
      code: 'FIN5KM23',
      mode: 'distance' as const,
      target: 5000,
      minsAgo: 45,
      rank: 1,
    },
    {
      id: 'rm_seed_fin_2',
      code: 'FIN20M34',
      mode: 'timed' as const,
      target: 1200,
      minsAgo: 180,
      rank: 2,
    },
    {
      id: 'rm_seed_fin_3',
      code: 'FIN10K45',
      mode: 'distance' as const,
      target: 10000,
      minsAgo: 1440,
      rank: 1,
    },
  ];

  for (const r of recentDefs) {
    await prisma.room.create({
      data: {
        id: r.id,
        code: r.code,
        host_member_id: `${r.id}_m1`,
        mode: r.mode,
        target_value: r.target,
        title: buildRoomTitle(r.mode, r.target),
        slots: 4,
        status: 'finished',
        live_mode: 'live',
        notice_version: 'v1',
        event_version: 5,
        go_at: ago(r.minsAgo + 30),
        finished_at: ago(r.minsAgo),
        created_by: 'u_seed_recent',
        members: {
          create: [
            {
              id: `${r.id}_m1`,
              subject_id: 'u_seed_recent',
              subject_type: 'user',
              name: 'Aarav',
              color: ROOM_PALETTE[0],
              premium: true,
              notice_version: 'v1',
              notice_accepted_at: ago(r.minsAgo + 35),
            },
            {
              id: `${r.id}_m2`,
              subject_id: 'u_seed_peer',
              subject_type: 'user',
              name: 'Meera',
              color: ROOM_PALETTE[1],
              premium: false,
              notice_version: 'v1',
              notice_accepted_at: ago(r.minsAgo + 32),
            },
          ],
        },
        results: {
          create: [
            {
              member_id: `${r.id}_m1`,
              distance_m: r.mode === 'distance' ? r.target : 4200,
              finish_s: r.mode === 'distance' ? 1320 : null,
              rank: r.rank,
              tied: false,
            },
            {
              member_id: `${r.id}_m2`,
              distance_m: r.mode === 'distance' ? r.target : 3900,
              finish_s: r.mode === 'distance' ? 1410 : null,
              rank: r.rank === 1 ? 2 : 1,
              tied: false,
            },
          ],
        },
      },
    });
  }

  // 2. Open lobby room (partial)
  await prisma.room.create({
    data: {
      id: 'rm_seed_lobby_open',
      code: 'LBYOPN22',
      host_member_id: 'mb_seed_open_1',
      mode: 'distance',
      target_value: 5000,
      title: buildRoomTitle('distance', 5000),
      slots: 6,
      status: 'lobby',
      notice_version: 'v1',
      event_version: 2,
      created_by: 'u_seed_lobby',
      members: {
        create: [
          {
            id: 'mb_seed_open_1',
            subject_id: 'u_seed_lobby',
            subject_type: 'user',
            name: 'Kabir',
            color: ROOM_PALETTE[0],
            notice_version: 'v1',
            notice_accepted_at: now,
          },
          {
            id: 'mb_seed_open_2',
            subject_id: 'u_seed_lobby_p2',
            subject_type: 'user',
            name: 'Diya',
            color: ROOM_PALETTE[1],
            notice_version: 'v1',
            notice_accepted_at: now,
          },
        ],
      },
    },
  });

  // 3. Full lobby room
  await prisma.room.create({
    data: {
      id: 'rm_seed_lobby_full',
      code: 'LBYFUL33',
      host_member_id: 'mb_seed_full_1',
      mode: 'timed',
      target_value: 1200,
      title: buildRoomTitle('timed', 1200),
      slots: 2,
      status: 'lobby',
      notice_version: 'v1',
      event_version: 2,
      created_by: 'u_seed_full_host',
      members: {
        create: [
          {
            id: 'mb_seed_full_1',
            subject_id: 'u_seed_full_host',
            subject_type: 'user',
            name: 'Rohan',
            color: ROOM_PALETTE[0],
            notice_version: 'v1',
            notice_accepted_at: now,
          },
          {
            id: 'mb_seed_full_2',
            subject_id: 'u_seed_full_p2',
            subject_type: 'user',
            name: 'Sana',
            color: ROOM_PALETTE[1],
            notice_version: 'v1',
            notice_accepted_at: now,
          },
        ],
      },
    },
  });

  // 4. Lobby room with a guest (results_only)
  await prisma.room.create({
    data: {
      id: 'rm_seed_lobby_guest',
      code: 'LBYGST44',
      host_member_id: 'mb_seed_gst_1',
      mode: 'distance',
      target_value: 3000,
      title: buildRoomTitle('distance', 3000),
      slots: 4,
      status: 'lobby',
      notice_version: 'v1',
      event_version: 2,
      created_by: 'u_seed_gst_host',
      members: {
        create: [
          {
            id: 'mb_seed_gst_1',
            subject_id: 'u_seed_gst_host',
            subject_type: 'user',
            name: 'Vikram',
            color: ROOM_PALETTE[0],
            notice_version: 'v1',
            notice_accepted_at: now,
          },
          {
            id: 'mb_seed_gst_2',
            subject_id: 'g_seed_guest_1',
            subject_type: 'guest',
            name: 'GuestRunner',
            color: ROOM_PALETTE[1],
            notice_version: 'v1',
            notice_accepted_at: now,
          },
        ],
      },
    },
  });

  // 5. Countdown room
  await prisma.room.create({
    data: {
      id: 'rm_seed_countdown',
      code: 'CNTDWN55',
      host_member_id: 'mb_seed_cd_1',
      mode: 'distance',
      target_value: 5000,
      title: buildRoomTitle('distance', 5000),
      slots: 2,
      status: 'countdown',
      live_mode: 'live',
      notice_version: 'v1',
      event_version: 3,
      go_at: ahead(5),
      created_by: 'u_seed_cd_host',
      members: {
        create: [
          {
            id: 'mb_seed_cd_1',
            subject_id: 'u_seed_cd_host',
            subject_type: 'user',
            name: 'Arjun',
            color: ROOM_PALETTE[0],
          },
          {
            id: 'mb_seed_cd_2',
            subject_id: 'u_seed_cd_p2',
            subject_type: 'user',
            name: 'Tara',
            color: ROOM_PALETTE[1],
          },
        ],
      },
    },
  });

  // 6. Live room
  await prisma.room.create({
    data: {
      id: 'rm_seed_live',
      code: 'LIVERM66',
      host_member_id: 'mb_seed_live_1',
      mode: 'distance',
      target_value: 5000,
      title: buildRoomTitle('distance', 5000),
      slots: 2,
      status: 'live',
      live_mode: 'live',
      notice_version: 'v1',
      event_version: 4,
      go_at: ago(3),
      created_by: 'u_seed_live_host',
      members: {
        create: [
          {
            id: 'mb_seed_live_1',
            subject_id: 'u_seed_live_host',
            subject_type: 'user',
            name: 'Neha',
            color: ROOM_PALETTE[0],
          },
          {
            id: 'mb_seed_live_2',
            subject_id: 'u_seed_live_p2',
            subject_type: 'user',
            name: 'Kiran',
            color: ROOM_PALETTE[1],
          },
        ],
      },
    },
  });

  // 7. Closed / cancelled room
  await prisma.room.create({
    data: {
      id: 'rm_seed_closed',
      code: 'CLSEDR77',
      host_member_id: null,
      mode: 'distance',
      target_value: 1000,
      title: buildRoomTitle('distance', 1000),
      slots: 4,
      status: 'cancelled',
      notice_version: 'v1',
      event_version: 2,
      finished_at: ago(120),
      closed_at: ago(120),
      closed_reason: 'empty',
      created_by: 'u_seed_closed_host',
    },
  });

  // 8. Running room with 4 runners
  await prisma.room.create({
    data: {
      id: 'rm_seed_live_4',
      code: 'RUN4LIVE',
      host_member_id: 'mb_seed_live4_1',
      mode: 'distance',
      target_value: 5000,
      title: buildRoomTitle('distance', 5000),
      slots: 4,
      status: 'live',
      live_mode: 'live',
      notice_version: 'v1',
      event_version: 5,
      go_at: ago(4),
      created_by: 'u_seed_live4_1',
      members: {
        create: [0, 1, 2, 3].map((idx) => ({
          id: `mb_seed_live4_${idx + 1}`,
          subject_id: `u_seed_live4_${idx + 1}`,
          subject_type: 'user',
          name: ['Aarav', 'Meera', 'Kabir', 'Diya'][idx],
          color: ROOM_PALETTE[idx % ROOM_PALETTE.length],
          premium: idx === 0,
        })),
      },
    },
  });

  // 9. Running room with 20 runners
  await prisma.room.create({
    data: {
      id: 'rm_seed_live_20',
      code: 'RUN20LIV',
      host_member_id: 'mb_seed_live20_1',
      mode: 'distance',
      target_value: 10000,
      title: buildRoomTitle('distance', 10000),
      slots: 20,
      status: 'live',
      live_mode: 'live',
      notice_version: 'v1',
      event_version: 22,
      go_at: ago(8),
      created_by: 'u_seed_live20_1',
      members: {
        create: Array.from({ length: 20 }, (_, idx) => ({
          id: `mb_seed_live20_${idx + 1}`,
          subject_id: `u_seed_live20_${idx + 1}`,
          subject_type: 'user',
          name: `Runner_${idx + 1}`,
          color: ROOM_PALETTE[idx % ROOM_PALETTE.length],
          premium: idx % 3 === 0,
        })),
      },
    },
  });

  // 10. Finished room with a left runner (and verified winner + DNF/left mix)
  await prisma.room.create({
    data: {
      id: 'rm_seed_fin_left',
      code: 'FINLFT88',
      host_member_id: 'mb_seed_fl_1',
      mode: 'distance',
      target_value: 5000,
      title: buildRoomTitle('distance', 5000),
      slots: 3,
      status: 'finished',
      live_mode: 'live',
      notice_version: 'v1',
      event_version: 7,
      go_at: ago(35),
      finished_at: ago(15),
      closed_at: ago(15),
      closed_reason: 'all_finished',
      created_by: 'u_seed_fl_1',
      members: {
        create: [
          {
            id: 'mb_seed_fl_1',
            subject_id: 'u_seed_fl_1',
            subject_type: 'user',
            name: 'Vikram',
            color: ROOM_PALETTE[0],
            premium: true,
          },
          {
            id: 'mb_seed_fl_2',
            subject_id: 'u_seed_fl_2',
            subject_type: 'user',
            name: 'Sana',
            color: ROOM_PALETTE[1],
            premium: false,
          },
          {
            id: 'mb_seed_fl_3',
            subject_id: 'u_seed_fl_3',
            subject_type: 'user',
            name: 'Rohan',
            color: ROOM_PALETTE[2],
            left_at: ago(28),
          },
        ],
      },
      results: {
        create: [
          {
            member_id: 'mb_seed_fl_1',
            distance_m: 5000,
            finish_s: 1210,
            rank: 1,
            tied: false,
            left_early: false,
            activity_status: 'verified',
          },
          {
            member_id: 'mb_seed_fl_2',
            distance_m: 5000,
            finish_s: 1295,
            rank: 2,
            tied: false,
            left_early: false,
            activity_status: 'pending',
          },
          {
            member_id: 'mb_seed_fl_3',
            distance_m: 1850,
            finish_s: null,
            rank: 3,
            tied: false,
            left_early: true,
            activity_status: 'left',
          },
        ],
      },
    },
  });

  // 11. Active timed room
  await prisma.room.create({
    data: {
      id: 'rm_seed_timed_live',
      code: 'TIMED99L',
      host_member_id: 'mb_seed_tl_1',
      mode: 'timed',
      target_value: 1200,
      title: buildRoomTitle('timed', 1200),
      slots: 4,
      status: 'live',
      live_mode: 'live',
      notice_version: 'v1',
      event_version: 5,
      go_at: ago(5),
      created_by: 'u_seed_tl_1',
      members: {
        create: [0, 1, 2].map((idx) => ({
          id: `mb_seed_tl_${idx + 1}`,
          subject_id: `u_seed_tl_${idx + 1}`,
          subject_type: 'user',
          name: ['Tara', 'Neha', 'Kiran'][idx],
          color: ROOM_PALETTE[idx % ROOM_PALETTE.length],
        })),
      },
    },
  });

  console.log(
    'Seeded room-service scenarios: 3 recent finished, lobby (open/full/guest), countdown, live (2/4/20 runners), finished-with-left, timed live, closed.',
  );
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
