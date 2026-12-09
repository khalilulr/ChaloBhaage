import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';

export class LedgerQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  cursor?: string;
}

export class InternalDebitDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  owner_id!: string;

  @ApiProperty({ enum: ['guest', 'user'] })
  @IsString()
  @IsIn(['guest', 'user'])
  owner_type!: 'guest' | 'user';

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  amount!: number;

  @ApiProperty({ enum: ['level_skip'] })
  @IsString()
  @IsIn(['level_skip'])
  reason!: 'level_skip';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ref_id?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  idempotency_key?: string;
}

export class InternalRefundDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  owner_id!: string;

  @ApiPropertyOptional({ enum: ['guest', 'user'], default: 'user' })
  @IsOptional()
  @IsString()
  @IsIn(['guest', 'user'])
  owner_type?: 'guest' | 'user';

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  ref_id!: string;

  @ApiPropertyOptional({ minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  amount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  idempotency_key?: string;
}

export class InternalEstimateDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  owner_id!: string;

  @ApiPropertyOptional({ enum: ['guest', 'user'] })
  @IsOptional()
  @IsString()
  @IsIn(['guest', 'user'])
  owner_type?: 'guest' | 'user';

  @ApiProperty({ enum: ['run', 'walk', 'treadmill'] })
  @IsString()
  @IsIn(['run', 'walk', 'treadmill'])
  type!: 'run' | 'walk' | 'treadmill';

  @ApiProperty()
  @IsNumber()
  distance_m!: number;

  @ApiProperty()
  @IsNumber()
  duration_s!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  avg_pace_s_per_km?: number | null;
}

export class AdminAdjustDto {
  @ApiProperty({ description: 'Non-zero integer adjustment delta' })
  @IsInt()
  delta!: number;

  @ApiProperty({ minLength: 5, maxLength: 500 })
  @IsString()
  note!: string;

  @ApiPropertyOptional({ enum: ['guest', 'user'], default: 'user' })
  @IsOptional()
  @IsString()
  @IsIn(['guest', 'user'])
  owner_type?: 'guest' | 'user';
}
