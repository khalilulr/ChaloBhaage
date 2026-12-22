import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

export const SHOP_CATEGORIES = ['card_theme', 'route_color', 'streak_freeze', 'other'] as const;
export type ShopCategory = (typeof SHOP_CATEGORIES)[number];

export class PurchaseItemDto {
  @ApiProperty({ example: 'theme_dusk' })
  @IsString()
  @IsNotEmpty()
  item_id!: string;
}

export class EquipItemDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  equipped!: boolean;
}

export class UseConsumableDto {
  @ApiProperty({ example: 'usr_123' })
  @IsString()
  @IsNotEmpty()
  owner_id!: string;

  @ApiPropertyOptional({ default: 'streak_freeze', example: 'streak_freeze' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  item_id?: string;

  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  quantity?: number;

  @ApiPropertyOptional({ example: '2026-12-18' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  ref_id?: string;

  @ApiPropertyOptional({ example: 'freeze_usr_123_2026-12-18' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  idempotency_key?: string;

  @ApiPropertyOptional({ default: 'streak_freeze_applied', example: 'streak_freeze_applied' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reason?: string;
}

export class ReleaseConsumableDto {
  @ApiPropertyOptional({ example: 'streak_freeze:usr_123:2026-12-21' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  idempotency_key?: string;

  @ApiPropertyOptional({ example: 'progression_tx_failed' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reason?: string;
}

export class AdminCreateShopItemDto {
  @ApiProperty({ example: 'theme_aurora' })
  @IsString()
  @MinLength(2)
  @MaxLength(64)
  @Matches(/^[a-z0-9_]+$/, { message: 'id must contain lowercase letters, digits, or _' })
  id!: string;

  @ApiProperty({ example: 'Aurora' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ default: '', example: 'Northern lights card background.' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiProperty({ enum: SHOP_CATEGORIES, example: 'card_theme' })
  @IsString()
  @IsIn(SHOP_CATEGORIES)
  category!: ShopCategory;

  @ApiProperty({ minimum: 1, maximum: 1000000, example: 250 })
  @IsInt()
  @Min(1)
  @Max(1000000)
  price!: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  is_consumable?: boolean;

  @ApiPropertyOptional({ nullable: true, example: 1 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(10000)
  max_owned?: number | null;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  is_pro_only?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @ApiPropertyOptional({ default: 100 })
  @IsOptional()
  @IsInt()
  @Min(-10000)
  @Max(100000)
  sort_order?: number;

  @ApiPropertyOptional({
    example: { icon_key: 'card_theme_aurora', colors: ['#064E3B', '#34D399'] },
  })
  @IsOptional()
  @IsObject()
  preview?: Record<string, unknown>;

  @ApiPropertyOptional({ nullable: true, example: '2026-01-01T00:00:00.000Z' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  available_from?: string | null;

  @ApiPropertyOptional({ nullable: true, example: '2027-01-01T00:00:00.000Z' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  available_to?: string | null;
}

export class AdminUpdateShopItemDto {
  @ApiPropertyOptional({ example: 'Aurora Pro' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ example: 'Updated description.' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 1000000, example: 300 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000000)
  price?: number;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  is_pro_only?: boolean;

  @ApiPropertyOptional({ nullable: true, example: 1 })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(10000)
  max_owned?: number | null;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @ApiPropertyOptional({ example: 15 })
  @IsOptional()
  @IsInt()
  @Min(-10000)
  @Max(100000)
  sort_order?: number;

  @ApiPropertyOptional({ example: { icon_key: 'card_theme_aurora', colors: ['#064E3B'] } })
  @IsOptional()
  @IsObject()
  preview?: Record<string, unknown>;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  available_from?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  available_to?: string | null;
}
