import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { RoomMode } from '../../../domain';

export class CreateRoomDto {
  @ApiPropertyOptional({ enum: ['timed', 'distance'], example: 'distance' })
  @IsOptional()
  @IsIn(['timed', 'distance'])
  race_type?: RoomMode;

  @ApiPropertyOptional({ enum: ['timed', 'distance'], example: 'distance' })
  @IsOptional()
  @IsIn(['timed', 'distance'])
  mode?: RoomMode;

  @ApiPropertyOptional({
    description: 'Target in UI units (km for distance, min for timed)',
    minimum: 1,
    example: 5,
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  target?: number;

  @ApiPropertyOptional({
    description: 'Legacy target in meters (distance) or seconds (timed)',
    minimum: 1,
    example: 5000,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  target_value?: number;

  @ApiProperty({ minimum: 2, maximum: 50, example: 4 })
  @IsInt()
  @Min(1)
  slots!: number;

  @ApiPropertyOptional({ example: 'v1' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  accept_notice_version?: string;

  @ApiPropertyOptional({ minLength: 1, maxLength: 64, example: 'Aarav' })
  @IsOptional()
  @IsString()
  @Length(1, 64)
  host_name?: string;

  @ApiPropertyOptional({ minLength: 1, maxLength: 64, example: 'Aarav' })
  @IsOptional()
  @IsString()
  @Length(1, 64)
  name?: string;
}

export class JoinRoomDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 64, example: 'Meera' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  runner_name?: string;

  @ApiPropertyOptional({ minLength: 1, maxLength: 64, example: 'Meera' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  name?: string;

  @ApiPropertyOptional({ example: 'v1' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  accept_notice_version?: string;

  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  accepted_notice_version?: string;

  @ApiPropertyOptional({ minLength: 8, maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(8, 128)
  device_id?: string;
}

export class UpdateRoomDto {
  @ApiProperty({ minimum: 2, maximum: 50, example: 3 })
  @IsInt()
  @Min(1)
  slots!: number;
}

export class FinishRoomDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: 128, example: 'act_01J...', nullable: true })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  activity_id?: string | null;

  @ApiProperty({ minimum: 0, example: 5000 })
  @IsNumber()
  @Min(0)
  distance_m!: number;

  @ApiProperty({ minimum: 0, example: 1420 })
  @IsNumber()
  @Min(0)
  duration_s!: number;
}

export class LeaveRoomDto {
  @ApiPropertyOptional({
    minimum: 0,
    example: 1850,
    description: 'Distance covered so far in metres when leaving a live race early',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  distance_m?: number;

  @ApiPropertyOptional({
    minimum: 0,
    example: 610,
    description: 'Elapsed duration in seconds when leaving a live race early',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  duration_s?: number;
}

export class LookupRoomQueryDto {
  @ApiProperty({ example: 'ABCD2345', minLength: 1, maxLength: 32 })
  @IsString()
  @MinLength(1)
  @MaxLength(32)
  code!: string;
}

export class RecentRoomsQueryDto {
  @ApiPropertyOptional({ default: 3, minimum: 1, maximum: 20, example: 3 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class AdminRoomRaceTypeConfigDto {
  @ApiProperty({ enum: ['distance', 'timed'] })
  @IsIn(['distance', 'timed'])
  type!: 'distance' | 'timed';

  @ApiProperty({ enum: ['km', 'min'] })
  @IsIn(['km', 'min'])
  unit!: 'km' | 'min';

  @ApiProperty({ type: [Number] })
  @IsArray()
  @IsNumber({}, { each: true })
  presets!: number[];

  @ApiProperty()
  @IsObject()
  custom!: { min: number; max: number; step: number; default: number };

  @ApiProperty()
  @IsNumber()
  default_target!: number;
}

export class AdminUpdateRoomConfigDto {
  @ApiPropertyOptional({ example: { min: 2, max: 20, default: 6 } })
  @IsOptional()
  @IsObject()
  slots?: { min: number; max: number; default: number };

  @ApiPropertyOptional({ type: [AdminRoomRaceTypeConfigDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AdminRoomRaceTypeConfigDto)
  race_types?: AdminRoomRaceTypeConfigDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  runner_name?: { min: number; max: number };

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(4)
  @Max(16)
  code_length?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  notice?: { version: string; title: string; body: string };

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  live_mode_text?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  results_only_mode_text?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  require_full_to_start?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  countdown_seconds?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(300)
  presence_timeout_s?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(86400)
  lobby_idle_timeout_s?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  finished_retention_days?: number;

  @ApiPropertyOptional({ minimum: 30, maximum: 86400, example: 14400 })
  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(86400)
  race_timeout_s?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 3600, example: 300 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  disconnect_finish_grace_s?: number;

  @ApiPropertyOptional({ minimum: 10, maximum: 5000, example: 500 })
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(5000)
  paths_max_points?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 600, example: 60 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(600)
  paths_rate_limit_per_min?: number;
}
