import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ActivitySplitDto {
  @ApiProperty({ example: 1 })
  km!: number;

  @ApiProperty({ example: 295 })
  seconds!: number;
}

export class LevelResultDto {
  @ApiProperty({ example: true })
  cleared!: boolean;

  @ApiProperty({ example: 4, nullable: true })
  new_level!: number | null;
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
