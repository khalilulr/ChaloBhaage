import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString } from 'class-validator';

export class ActivitySplitDto {
  @ApiProperty({ example: 1 })
  km!: number;

  @ApiProperty({ example: 295 })
  seconds!: number;

  @ApiPropertyOptional({ example: 295, description: 'Pace in seconds per km' })
  pace_s?: number;

  @ApiPropertyOptional({ example: 100, description: 'Relative pace percentage vs fastest split' })
  relative_pct?: number;
}

export class LevelResultDto {
  @ApiProperty({ example: true })
  cleared!: boolean;

  @ApiProperty({ example: 4, nullable: true })
  new_level!: number | null;
}

export class ActivityCoinsDto {
  @ApiProperty({ example: 40 })
  amount!: number;

  @ApiProperty({ enum: ['held', 'released', 'none'], example: 'released' })
  status!: 'held' | 'released' | 'none';
}

export class ActivityLevelClearedDto {
  @ApiProperty({ example: 3 })
  level_order!: number;

  @ApiProperty({ example: 4, nullable: true })
  next_level_order!: number | null;

  @ApiProperty({ example: 0 })
  bonus_coins!: number;
}

export class ActivityAppealSummaryDto {
  @ApiProperty({ example: 'pending' })
  status!: string;
}

export class ActivityRoutePreviewDto {
  @ApiProperty({
    type: 'array',
    items: { type: 'array', items: { type: 'number' } },
    example: [
      [0.12, 0.84],
      [0.51, 0.42],
      [0.89, 0.16],
    ],
  })
  points!: Array<[number, number]>;
}

export class UpdateActivityDto {
  @ApiProperty({ example: 'Morning Tempo Run', minLength: 1, maxLength: 80 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  title!: string;

  @ApiPropertyOptional({ example: 'Felt strong on the final km.', maxLength: 280, nullable: true })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  note?: string | null;
}

export class ActivityConfigResponseDto {
  @ApiProperty({
    example: {
      max_speed_kmh: 9,
      min_distance_m: 100,
      auto_pause: { enabled: true, speed_threshold_mps: 0.5, seconds: 10 },
      counts_for_levels: false,
      counts_for_rank: true,
      counts_for_streak: true,
      rank_scope: 'walk_only',
    },
  })
  walk!: Record<string, unknown>;

  @ApiProperty({
    example: {
      max_speed_kmh: 43.2,
      min_distance_m: 100,
      auto_pause: { enabled: true, speed_threshold_mps: 0.8, seconds: 10 },
      counts_for_levels: true,
      counts_for_rank: true,
      counts_for_streak: true,
      rank_scope: 'run',
    },
  })
  run!: Record<string, unknown>;

  @ApiProperty({
    example: {
      min_pace_s_per_km: 90,
      max_pace_s_per_km: 1800,
      step_length_m: 0.78,
      max_distance_km: 25,
      max_duration_s: 14400,
      daily_coin_cap: 100,
      flat_coins_per_km: 4,
      counts_for_levels: false,
      counts_for_rank: false,
      counts_for_streak: false,
    },
  })
  treadmill!: Record<string, unknown>;

  @ApiProperty({
    example: { good_max_accuracy_m: 15, weak_max_accuracy_m: 50, lost_after_s: 15 },
  })
  gps!: Record<string, unknown>;

  @ApiProperty({ example: { warn_below_pct: 15 } })
  battery!: Record<string, unknown>;

  @ApiProperty({ example: 3 })
  countdown_s!: number;

  @ApiProperty({ example: 1500 })
  unlock_hold_ms!: number;
}

export class ActivityDetailDto {
  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  id!: string;

  @ApiProperty({ enum: ['run', 'walk', 'treadmill'], example: 'run' })
  type!: string;

  @ApiProperty({
    enum: ['pending', 'verified', 'needs_review', 'rejected', 'left'],
    example: 'verified',
  })
  status!: string;

  @ApiProperty({ example: '2026-12-02T05:00:00.000Z', format: 'date-time' })
  started_at!: string;

  @ApiProperty({ example: 5120.4, nullable: true })
  distance_m!: number | null;

  @ApiProperty({ example: 1500 })
  duration_s!: number;

  @ApiProperty({ example: 293.0, nullable: true })
  avg_pace_s_per_km!: number | null;

  @ApiProperty({ example: 280, nullable: true })
  best_km_s!: number | null;

  @ApiProperty({ type: [ActivitySplitDto] })
  splits!: ActivitySplitDto[];

  @ApiProperty({ example: 40, nullable: true })
  coins_awarded!: number | null;

  @ApiProperty({ type: LevelResultDto, nullable: true })
  level_result!: LevelResultDto | null;

  @ApiPropertyOptional({
    example: 'http://localhost:9000/chalobhaage-tracks/tracks/2026/12/a_...json.gz?...',
    nullable: true,
    description: 'Signed GET URL for raw gzipped track (runs only when track_ref exists)',
  })
  route_url!: string | null;

  @ApiPropertyOptional({ example: 'Morning Run', nullable: true })
  title?: string | null;

  @ApiPropertyOptional({ example: 'Easy recovery pace', nullable: true })
  note?: string | null;

  @ApiPropertyOptional({ example: 280, nullable: true })
  best_km_pace?: number | null;

  @ApiPropertyOptional({ example: 3400, nullable: true })
  steps?: number | null;

  @ApiPropertyOptional({ type: ActivityRoutePreviewDto, nullable: true })
  route_preview?: ActivityRoutePreviewDto | null;

  @ApiPropertyOptional({ type: ActivityCoinsDto })
  coins?: ActivityCoinsDto;

  @ApiPropertyOptional({ type: ActivityLevelClearedDto, nullable: true })
  level_cleared?: ActivityLevelClearedDto | null;

  @ApiPropertyOptional({ example: true })
  can_share?: boolean;

  @ApiPropertyOptional({ example: null, nullable: true })
  share_disabled_reason?: string | null;

  @ApiPropertyOptional({ example: false })
  can_appeal?: boolean;

  @ApiPropertyOptional({ type: ActivityAppealSummaryDto, nullable: true })
  appeal?: ActivityAppealSummaryDto | null;

  @ApiPropertyOptional({ example: true })
  can_delete?: boolean;

  @ApiPropertyOptional({ example: true })
  can_edit?: boolean;
}

export class ActivityNeedsReviewDto {
  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  id!: string;

  @ApiProperty({ enum: ['run', 'walk', 'treadmill'], example: 'run' })
  type!: string;

  @ApiProperty({ enum: ['needs_review'], example: 'needs_review' })
  status!: 'needs_review';

  @ApiProperty({ example: '2026-12-02T05:00:00.000Z', format: 'date-time' })
  started_at!: string;

  @ApiProperty({ example: 5120.4, nullable: true })
  distance_m!: number | null;

  @ApiProperty({ example: 1500 })
  duration_s!: number;

  @ApiProperty({ example: true })
  appeal_available!: true;

  @ApiProperty({ example: true })
  coins_held!: true;

  @ApiPropertyOptional({ example: 'Morning Run', nullable: true })
  title?: string | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  note?: string | null;

  @ApiPropertyOptional({ example: 293.0, nullable: true })
  avg_pace_s_per_km?: number | null;

  @ApiPropertyOptional({ example: null, nullable: true })
  best_km_pace?: number | null;

  @ApiPropertyOptional({ example: 3400, nullable: true })
  steps?: number | null;

  @ApiPropertyOptional({ type: [ActivitySplitDto] })
  splits?: ActivitySplitDto[];

  @ApiPropertyOptional({ type: ActivityRoutePreviewDto, nullable: true })
  route_preview?: ActivityRoutePreviewDto | null;

  @ApiPropertyOptional({ type: ActivityCoinsDto })
  coins?: ActivityCoinsDto;

  @ApiPropertyOptional({ type: ActivityLevelClearedDto, nullable: true })
  level_cleared?: ActivityLevelClearedDto | null;

  @ApiPropertyOptional({ example: false })
  can_share?: boolean;

  @ApiPropertyOptional({ example: 'pending_review', nullable: true })
  share_disabled_reason?: string | null;

  @ApiPropertyOptional({ example: true })
  can_appeal?: boolean;

  @ApiPropertyOptional({ type: ActivityAppealSummaryDto, nullable: true })
  appeal?: ActivityAppealSummaryDto | null;

  @ApiPropertyOptional({ example: true })
  can_delete?: boolean;

  @ApiPropertyOptional({ example: true })
  can_edit?: boolean;
}

export class ActivityListItemDto {
  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  id!: string;

  @ApiProperty({ enum: ['run', 'walk', 'treadmill'], example: 'run' })
  type!: string;

  @ApiProperty({ example: '2026-12-02T05:00:00.000Z', format: 'date-time' })
  started_at!: string;

  @ApiProperty({ example: 5120.4, nullable: true })
  distance_m!: number | null;

  @ApiProperty({ example: 293.0, nullable: true })
  avg_pace_s_per_km!: number | null;

  @ApiProperty({
    enum: ['pending', 'verified', 'needs_review', 'rejected', 'left'],
    example: 'verified',
  })
  status!: string;

  @ApiProperty({ example: '_p~iF~ps|U_ulLnnqC', nullable: true })
  route_polyline!: string | null;
}

export class ActivityListResponseDto {
  @ApiProperty({ type: [ActivityListItemDto] })
  items!: ActivityListItemDto[];

  @ApiProperty({ nullable: true, example: 'eyJzIjoiMjAyNi...' })
  next_cursor!: string | null;

  @ApiProperty({ example: false })
  has_more!: boolean;
}

export class ActivitySummaryDto {
  @ApiProperty({ example: 42.5 })
  total_km!: number;

  @ApiProperty({ example: 6 })
  runs!: number;

  @ApiProperty({ example: 2 })
  walks!: number;

  @ApiProperty({ example: 1340, nullable: true })
  best_5k_s!: number | null;

  @ApiProperty({
    example: null,
    nullable: true,
    description: 'Always null (TODO: owned by progression-service)',
  })
  current_streak_days!: number | null;
}

export class InternalDeviceDto {
  @ApiProperty({ nullable: true, example: 'Pixel 8' })
  model!: string | null;

  @ApiProperty({ nullable: true, example: '1.4.0' })
  app_version!: string | null;

  @ApiProperty({ example: false })
  mock_location!: boolean;
}

export class InternalActivityDetailDto {
  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  id!: string;

  @ApiProperty({ example: 'u_01JDP9...' })
  owner_id!: string;

  @ApiProperty({ enum: ['guest', 'user'], example: 'user' })
  owner_type!: string;

  @ApiProperty({ enum: ['run', 'walk', 'treadmill'], example: 'run' })
  type!: string;

  @ApiProperty({
    enum: ['pending', 'verified', 'needs_review', 'rejected', 'left'],
    example: 'pending',
  })
  status!: string;

  @ApiProperty({ example: '2026-12-02T05:00:00.000Z', format: 'date-time' })
  started_at!: string;

  @ApiProperty({ example: '2026-12-02T05:25:00.000Z', format: 'date-time' })
  ended_at!: string;

  @ApiProperty({ example: 1500 })
  duration_s!: number;

  @ApiProperty({ example: 5120.4 })
  computed_distance_m!: number;

  @ApiProperty({ example: 5200 })
  reported_distance_m!: number;

  @ApiProperty({ example: 120 })
  point_count!: number;

  @ApiProperty({ example: 2 })
  dropped_points!: number;

  @ApiProperty({ example: 3400, nullable: true })
  steps!: number | null;

  @ApiProperty({ example: 25.4, nullable: true })
  elevation_gain_m!: number | null;

  @ApiProperty({ example: 293.0, nullable: true })
  avg_pace_s_per_km!: number | null;

  @ApiProperty({ example: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' })
  payload_hash!: string;

  @ApiProperty({ type: [Number], example: [290, 295] })
  splits!: number[];

  @ApiProperty({ type: InternalDeviceDto })
  device!: InternalDeviceDto;

  @ApiProperty({ nullable: true, example: 'tracks/2026/12/a_01JDP9.json.gz' })
  track_ref!: string | null;

  @ApiProperty({ nullable: true, example: 'room_weekly_5k' })
  room_id!: string | null;

  @ApiProperty({ example: 'gps' })
  source!: string;

  @ApiProperty({ example: true })
  track_available!: boolean;

  @ApiProperty({ nullable: true, example: 40 })
  coins_awarded!: number | null;

  @ApiProperty({ nullable: true, example: '_p~iF~ps|U_ulLnnqC' })
  route_polyline!: string | null;

  @ApiProperty({ nullable: true, example: null, format: 'date-time' })
  deleted_at!: string | null;
}
