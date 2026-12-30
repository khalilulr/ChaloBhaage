import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class TrackPointDto {
  @ApiProperty({ example: 28.6139, description: 'WGS84 latitude in [-90, 90]' })
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ example: 77.209, description: 'WGS84 longitude in [-180, 180]' })
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;

  @ApiProperty({
    example: 0,
    description: 'Elapsed seconds from activity start (>= 0, strictly increasing)',
  })
  @IsNumber()
  @Min(0)
  t!: number;

  @ApiPropertyOptional({ example: 8.5, description: 'Horizontal accuracy in metres [0, 1000]' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  acc?: number;

  @ApiPropertyOptional({ example: 215.2, description: 'Altitude in metres' })
  @IsOptional()
  @IsNumber()
  alt?: number;
}

export class SubmitActivityDto {
  @ApiProperty({
    example: 'run-2026-12-01-001',
    minLength: 8,
    maxLength: 64,
    pattern: '^[A-Za-z0-9-]{8,64}$',
    description: 'Client-generated idempotency ID (must equal Idempotency-Key header)',
  })
  client_run_id!: string;

  @ApiPropertyOptional({
    enum: ['run', 'walk', 'treadmill'],
    example: 'run',
    description: 'Alias for activity_type (backward compatible)',
  })
  type?: 'run' | 'walk' | 'treadmill';

  @ApiPropertyOptional({
    enum: ['sensor', 'console', 'manual'],
    example: 'sensor',
    description: 'Alias for source on treadmill submissions',
  })
  distance_source?: 'sensor' | 'console' | 'manual';

  @ApiProperty({ enum: ['run', 'walk', 'treadmill'], example: 'run' })
  activity_type!: 'run' | 'walk' | 'treadmill';

  @ApiProperty({ example: '2026-12-02T05:00:00.000Z', format: 'date-time' })
  started_at!: string;

  @ApiProperty({ example: '2026-12-02T05:25:00.000Z', format: 'date-time' })
  ended_at!: string;

  @ApiPropertyOptional({
    example: 1500,
    minimum: 1,
    maximum: 86400,
    description:
      'Active duration in seconds (required for treadmill; must not exceed ended_at - started_at by > 5 s)',
  })
  duration_s?: number;

  @ApiPropertyOptional({
    example: 5000,
    minimum: 0,
    maximum: 250000,
    description:
      'Client-reported distance in metres (alias supported alongside distance_m for treadmill)',
  })
  reported_distance_m?: number;

  @ApiPropertyOptional({
    example: 5000,
    minimum: 0,
    maximum: 250000,
    description:
      'Distance in metres (required for treadmill via distance_m or reported_distance_m)',
  })
  distance_m?: number;

  @ApiPropertyOptional({
    example: 4200,
    minimum: 0,
    description: 'Non-negative integer step count (required for walk)',
  })
  steps?: number;

  @ApiPropertyOptional({
    example: 'manual',
    description: 'Treadmill telemetry source (required for treadmill)',
  })
  source?: string;

  @ApiPropertyOptional({
    example: 'room_42',
    nullable: true,
    description: 'Optional room identifier for run and walk (rejected for treadmill)',
  })
  room_id?: string | null;

  @ApiPropertyOptional({ example: 'Pixel 8', nullable: true })
  device_model?: string | null;

  @ApiPropertyOptional({ example: '1.4.0', nullable: true })
  app_version?: string | null;

  @ApiPropertyOptional({
    example: false,
    nullable: true,
    description: 'Client mock-location telemetry flag (defaults to false)',
  })
  mock_location?: boolean | null;

  @ApiPropertyOptional({
    type: [TrackPointDto],
    description: 'GPS track points (required for run and walk; 2 to 20,000 points)',
  })
  track?: TrackPointDto[];
}

export class SubmitActivityResponseDto {
  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  activity_id!: string;

  @ApiProperty({ enum: ['pending', 'verified', 'rejected', 'left'], example: 'pending' })
  status!: string;

  @ApiProperty({ example: 40 })
  estimated_coins!: number;

  @ApiPropertyOptional({ example: true })
  counts_for_streak?: boolean;

  @ApiPropertyOptional({ example: false })
  counts_for_levels?: boolean;

  @ApiPropertyOptional({ example: false })
  counts_for_rank?: boolean;
}

export class SaveRoomPartialActivityDto {
  @ApiProperty({ example: 'u_01JDP9...' })
  @IsString()
  @IsNotEmpty()
  owner_id!: string;

  @ApiPropertyOptional({ enum: ['guest', 'user'], example: 'user' })
  @IsOptional()
  @IsString()
  @IsIn(['guest', 'user'])
  owner_type?: 'guest' | 'user';

  @ApiProperty({ example: 'room-leave-r_01-m_01' })
  @IsString()
  @IsNotEmpty()
  client_run_id!: string;

  @ApiProperty({ example: 'r_01J...' })
  @IsString()
  @IsNotEmpty()
  room_id!: string;

  @ApiPropertyOptional({ enum: ['run', 'walk'], example: 'run' })
  @IsOptional()
  @IsString()
  @IsIn(['run', 'walk'])
  activity_type?: 'run' | 'walk';

  @ApiProperty({ example: '2026-12-02T05:00:00.000Z', format: 'date-time' })
  @IsISO8601({ strict: true })
  started_at!: string;

  @ApiProperty({ example: '2026-12-02T05:10:00.000Z', format: 'date-time' })
  @IsISO8601({ strict: true })
  ended_at!: string;

  @ApiProperty({ example: 600, minimum: 0 })
  @IsNumber()
  @Min(0)
  duration_s!: number;

  @ApiProperty({ example: 1850.5, minimum: 0 })
  @IsNumber()
  @Min(0)
  distance_m!: number;

  @ApiPropertyOptional({ type: [TrackPointDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TrackPointDto)
  track?: TrackPointDto[];
}

export class SaveRoomPartialActivityResponseDto {
  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  activity_id!: string;

  @ApiProperty({ enum: ['left'], example: 'left' })
  status!: string;

  @ApiProperty({ example: 1850.5 })
  distance_m!: number;

  @ApiProperty({ example: 600 })
  duration_s!: number;

  @ApiProperty({ example: false })
  replayed!: boolean;
}
