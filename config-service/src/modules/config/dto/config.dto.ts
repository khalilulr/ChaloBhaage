import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsISO8601, IsOptional, IsString, Length, Max, Min } from 'class-validator';

export class PublishConfigDto {
  @ApiProperty({ minLength: 5, maxLength: 200, example: 'Adjust level 5 coin reward' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(5, 200)
  summary!: string;

  @ApiPropertyOptional({
    format: 'date-time',
    example: '2026-12-10T00:00:00.000Z',
    description: 'Optional future effective timestamp; defaults to now.',
  })
  @IsOptional()
  @IsISO8601()
  effective_at?: string;
}

export class RollbackConfigDto {
  @ApiProperty({ minimum: 1, example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  version!: number;

  @ApiProperty({ minLength: 5, maxLength: 200, example: 'Revert broken shop pricing' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(5, 200)
  summary!: string;
}

export class AuditQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional({ minimum: 0, default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
