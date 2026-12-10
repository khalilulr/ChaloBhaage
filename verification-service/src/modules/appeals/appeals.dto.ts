import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class CreateAppealDto {
  @ApiProperty({ minLength: 10, maxLength: 1000, example: 'GPS drifted inside an underpass.' })
  @IsOptional()
  @IsString()
  reason?: string;
}

export class ListAppealsQueryDto {
  @ApiPropertyOptional({ enum: ['open', 'upheld', 'overturned', 'all'], default: 'open' })
  @IsOptional()
  @IsEnum(['open', 'upheld', 'overturned', 'all'])
  status?: 'open' | 'upheld' | 'overturned' | 'all';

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

export class DecideAppealDto {
  @ApiProperty({ enum: ['overturned', 'upheld'] })
  @IsEnum(['overturned', 'upheld'])
  outcome!: 'overturned' | 'upheld';

  @ApiProperty({
    minLength: 5,
    maxLength: 500,
    example: 'Verified cadence and route against split times.',
  })
  @IsOptional()
  @IsString()
  note?: string;
}
