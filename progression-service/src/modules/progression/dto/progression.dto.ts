import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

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
  type?: 'run' | 'walk';

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class StreakFreezeDto {
  @ApiProperty({ example: '2026-12-09', description: 'Missed UTC date in YYYY-MM-DD format' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date!: string;
}
