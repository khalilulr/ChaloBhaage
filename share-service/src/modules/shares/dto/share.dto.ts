import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  NormalizedPoint,
  SHARE_INCLUDE_OPTIONS,
  SHARE_KINDS,
  SHARE_STATUSES,
  SHARE_THEMES,
  ShareIncludeOption,
  ShareKind,
  ShareStatus,
  ShareTheme,
} from '../../../domain';

export class CreateShareDto {
  @ApiProperty({ enum: SHARE_KINDS, example: 'run' })
  @IsIn(SHARE_KINDS)
  kind!: ShareKind;

  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  ref_id!: string;

  @ApiProperty({ enum: SHARE_INCLUDE_OPTIONS, isArray: true, example: ['route', 'pace', 'coins'] })
  @IsArray()
  @IsString({ each: true })
  @IsIn(SHARE_INCLUDE_OPTIONS, { each: true })
  include!: ShareIncludeOption[];

  @ApiPropertyOptional({ enum: SHARE_THEMES, default: 'default', example: 'default' })
  @IsOptional()
  @IsString()
  @IsIn(SHARE_THEMES)
  theme?: ShareTheme;
}

export class CreateShareResponseDto {
  @ApiProperty({ example: 'sh_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  share_id!: string;

  @ApiProperty({ example: 'http://localhost:3007/s/AbCdEf1234' })
  url!: string;

  @ApiProperty({ example: 'http://localhost:3007/s/AbCdEf1234/image.png' })
  image_url!: string;
}

export class ShareListItemDto {
  @ApiProperty({ example: 'sh_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  share_id!: string;

  @ApiProperty({ example: 'AbCdEf1234' })
  token!: string;

  @ApiProperty({ enum: SHARE_KINDS, example: 'run' })
  kind!: ShareKind;

  @ApiProperty({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  ref_id!: string;

  @ApiProperty({ enum: SHARE_INCLUDE_OPTIONS, isArray: true, example: ['route', 'pace'] })
  include!: ShareIncludeOption[];

  @ApiProperty({ example: 'default' })
  theme!: string;

  @ApiProperty({ example: 'http://localhost:3007/s/AbCdEf1234' })
  url!: string;

  @ApiProperty({ example: 'http://localhost:3007/s/AbCdEf1234/image.png' })
  image_url!: string;

  @ApiProperty({ example: '2026-12-10T10:00:00.000Z', format: 'date-time' })
  created_at!: string;
}

export class ShareListResponseDto {
  @ApiProperty({ type: [ShareListItemDto] })
  items!: ShareListItemDto[];
}

export class ShareCardOptionsDto {
  @ApiPropertyOptional({ default: true, example: true })
  @IsOptional()
  @IsBoolean()
  route?: boolean;

  @ApiPropertyOptional({ default: true, example: true })
  @IsOptional()
  @IsBoolean()
  pace?: boolean;

  @ApiPropertyOptional({ default: false, example: true })
  @IsOptional()
  @IsBoolean()
  coins?: boolean;

  @ApiPropertyOptional({ default: false, example: false })
  @IsOptional()
  @IsBoolean()
  podium?: boolean;
}

export class CreateShareCardDto {
  @ApiPropertyOptional({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  activity_id?: string;

  @ApiPropertyOptional({ example: 'rm_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  room_id?: string;

  @ApiPropertyOptional({ example: 'rm_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  race_id?: string;

  @ApiPropertyOptional({ default: 'chalk', example: 'chalk' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  theme_id?: string;

  @ApiProperty({ type: ShareCardOptionsDto })
  @ValidateNested()
  @Type(() => ShareCardOptionsDto)
  options!: ShareCardOptionsDto;
}

export class ListShareCardsQueryDto {
  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 50, example: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  @ApiPropertyOptional({ example: 'eyJjIjoiMjAyNi0xMi0xMFQxMDowMDowMC4wMDBaIiwiaSI6InNoXzAxIn0' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @ApiPropertyOptional({ enum: SHARE_STATUSES, example: 'active' })
  @IsOptional()
  @IsIn(SHARE_STATUSES)
  status?: ShareStatus;
}

export class ShareCardEligibilityQueryDto {
  @ApiPropertyOptional({ example: 'a_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  activity_id?: string;

  @ApiPropertyOptional({ example: 'rm_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  room_id?: string;

  @ApiPropertyOptional({ example: 'rm_01JDP9X8T3M4K7V6Q2W5N1Z8YR' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  race_id?: string;
}

export interface ShareCardItemPayload {
  id: string;
  share_id: string;
  type: ShareKind;
  title: string;
  date: string;
  distance_label: string;
  route_preview: {
    points: NormalizedPoint[];
  };
  theme_id: string;
  options: {
    route: boolean;
    pace: boolean;
    coins: boolean;
    podium: boolean;
  };
  url: string;
  image_url: string | null;
  status: ShareStatus;
  thumbnail: {
    background: string;
    route_stroke: string;
  };
  created_at: string;
  existing?: boolean;
}
