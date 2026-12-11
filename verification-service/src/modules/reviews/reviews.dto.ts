import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class ListReviewsQueryDto {
  @ApiPropertyOptional({ enum: ['open', 'decided', 'all'], default: 'open' })
  @IsOptional()
  @IsEnum(['open', 'decided', 'all'])
  status?: 'open' | 'decided' | 'all';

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
  cursor?: string;
}

export class DecideReviewDto {
  @ApiProperty({ enum: ['cleared', 'confirmed_suspicious', 'need_info'] })
  @IsEnum(['cleared', 'confirmed_suspicious', 'need_info'])
  outcome!: 'cleared' | 'confirmed_suspicious' | 'need_info';

  @ApiProperty({
    minLength: 5,
    maxLength: 500,
    example: 'Verified split progression against terrain.',
  })
  @IsOptional()
  @IsString()
  note?: string;
}
