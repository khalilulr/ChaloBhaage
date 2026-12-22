import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { LEADERBOARD_SCOPES, LeaderboardScope } from '../../../domain';

export class PutFeaturedBadgesDto {
  @ApiProperty({ type: [String], maxItems: 3, example: ['first_run', 'ten_km_club'] })
  @IsArray()
  @ArrayMaxSize(3)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  badge_ids!: string[];
}

export class LeaderboardQueryDto {
  @ApiPropertyOptional({ enum: ['run', 'walk'], default: 'run' })
  @IsOptional()
  @IsString()
  @IsIn(['run', 'walk'])
  mode?: 'run' | 'walk';

  @ApiPropertyOptional({
    enum: ['run', 'walk'],
    deprecated: true,
    description: 'Legacy alias for mode',
  })
  @IsOptional()
  @IsString()
  @IsIn(['run', 'walk'])
  type?: 'run' | 'walk';

  @ApiPropertyOptional({
    enum: [...LEADERBOARD_SCOPES],
    default: 'global',
  })
  @IsOptional()
  @IsString()
  @IsIn([...LEADERBOARD_SCOPES])
  scope?: LeaderboardScope;

  @ApiPropertyOptional({ description: 'Opaque keyset pagination cursor from nextCursor' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 50, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class ProfileQueryDto {
  @ApiPropertyOptional({ enum: ['run', 'walk'], default: 'run' })
  @IsOptional()
  @IsString()
  @IsIn(['run', 'walk'])
  mode?: 'run' | 'walk';
}

export class AreaInputDto {
  @ApiProperty({ minLength: 1, maxLength: 100, example: 'Bengaluru' })
  @IsString()
  @IsNotEmpty()
  @Length(1, 100)
  city!: string;

  @ApiProperty({ minLength: 1, maxLength: 100, example: 'Karnataka' })
  @IsString()
  @IsNotEmpty()
  @Length(1, 100)
  state!: string;

  @ApiProperty({
    minLength: 2,
    maxLength: 2,
    example: 'IN',
    description: 'ISO 3166-1 alpha-2 country code',
  })
  @IsString()
  @Matches(/^[A-Za-z]{2}$/, { message: 'country must be a 2-letter ISO code' })
  country!: string;
}

export class UpdateAreaRanksDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional({
    type: AreaInputDto,
    nullable: true,
    description:
      'Required when enabling unless a stored area already exists; omitted/null when disabling.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @ValidateNested()
  @Type(() => AreaInputDto)
  area?: AreaInputDto | null;
}

export class StreakFreezeDto {
  @ApiProperty({ example: '2026-12-21', description: 'Missed date in user timezone (YYYY-MM-DD)' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date!: string;
}

export class UpdateStreakTimezoneDto {
  @ApiProperty({ example: 'Asia/Kolkata', description: 'IANA timezone identifier' })
  @IsString()
  @IsNotEmpty()
  @Length(1, 64)
  timezone!: string;
}

export class RevokeActivityDto {
  @ApiProperty({ example: 'act_01J...' })
  @IsString()
  @IsNotEmpty()
  activity_id!: string;

  @ApiPropertyOptional({ example: 'usr_01J...' })
  @IsOptional()
  @IsString()
  user_id?: string;
}
