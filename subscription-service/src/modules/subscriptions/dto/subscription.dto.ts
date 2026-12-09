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
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PURCHASE_STORES, PurchaseStore } from '../../../domain';

export class VerifySubscriptionDto {
  @ApiProperty({ enum: PURCHASE_STORES, example: 'google' })
  @IsIn(PURCHASE_STORES)
  store!: PurchaseStore;

  @ApiProperty({ example: 'pro_monthly' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  product_id!: string;

  @ApiProperty({ example: 'fake:active:30' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  purchase_token!: string;
}

export class RestorePurchaseItemDto {
  @ApiProperty({ enum: PURCHASE_STORES, example: 'google' })
  @IsIn(PURCHASE_STORES)
  store!: PurchaseStore;

  @ApiProperty({ example: 'pro_monthly' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  product_id!: string;

  @ApiProperty({ example: 'fake:active:30' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  purchase_token!: string;
}

export class RestoreSubscriptionsDto {
  @ApiPropertyOptional({ type: [RestorePurchaseItemDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RestorePurchaseItemDto)
  purchases?: RestorePurchaseItemDto[];
}

export class AdminGrantDto {
  @ApiProperty({ example: 'u_01HY...' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  user_id!: string;

  @ApiProperty({ minimum: 1, maximum: 3650, example: 30 })
  @IsInt()
  @Min(1)
  @Max(3650)
  days!: number;

  @ApiProperty({ minLength: 5, maxLength: 500, example: 'Promotional support grant' })
  @IsString()
  note!: string;
}

export class AdminRevokeDto {
  @ApiProperty({ example: 'u_01HY...' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  user_id!: string;

  @ApiProperty({ minLength: 5, maxLength: 500, example: 'Chargeback fraud revocation' })
  @IsString()
  note!: string;
}
