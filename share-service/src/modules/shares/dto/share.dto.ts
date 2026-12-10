import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  SHARE_INCLUDE_OPTIONS,
  SHARE_KINDS,
  SHARE_THEMES,
  ShareIncludeOption,
  ShareKind,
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
