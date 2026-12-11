import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_SLOTS, MIN_SLOTS, RoomMode } from '../../../domain';

export class CreateRoomDto {
  @ApiProperty({ enum: ['timed', 'distance'], example: 'distance' })
  @IsIn(['timed', 'distance'])
  mode!: RoomMode;

  @ApiProperty({
    description: 'Target meters (distance) or seconds (timed)',
    minimum: 1,
    example: 5000,
  })
  @IsInt()
  @Min(1)
  target_value!: number;

  @ApiProperty({ minimum: MIN_SLOTS, maximum: MAX_SLOTS, example: 4 })
  @IsInt()
  @Min(MIN_SLOTS)
  @Max(MAX_SLOTS)
  slots!: number;

  @ApiPropertyOptional({ minLength: 1, maxLength: 24, example: 'Aarav' })
  @IsOptional()
  @IsString()
  @Length(1, 24)
  host_name?: string;

  @ApiPropertyOptional({ minLength: 1, maxLength: 24, example: 'Aarav' })
  @IsOptional()
  @IsString()
  @Length(1, 24)
  name?: string;
}

export class JoinRoomDto {
  @ApiProperty({ minLength: 1, maxLength: 24, example: 'Meera' })
  @IsString()
  @MinLength(1)
  @MaxLength(24)
  name!: string;

  @ApiProperty({ example: '1' })
  @IsString()
  @MinLength(1)
  accepted_notice_version!: string;

  @ApiPropertyOptional({ minLength: 8, maxLength: 128 })
  @IsOptional()
  @IsString()
  @Length(8, 128)
  device_id?: string;
}

export class UpdateRoomDto {
  @ApiProperty({ minimum: MIN_SLOTS, maximum: MAX_SLOTS, example: 3 })
  @IsInt()
  @Min(MIN_SLOTS)
  @Max(MAX_SLOTS)
  slots!: number;
}

export class FinishRoomDto {
  @ApiProperty({ minLength: 1, maxLength: 128, example: 'act_01J...' })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  activity_id!: string;

  @ApiProperty({ minimum: 0, example: 5000 })
  @IsNumber()
  @Min(0)
  distance_m!: number;

  @ApiProperty({ minimum: 0, example: 1420 })
  @IsNumber()
  @Min(0)
  duration_s!: number;
}
