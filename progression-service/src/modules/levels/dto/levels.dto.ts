import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Min } from 'class-validator';

export class SkipLevelsDto {
  @ApiProperty({ minimum: 1, example: 1 })
  @IsInt()
  @Min(1)
  from_level!: number;

  @ApiProperty({ minimum: 1, example: 2 })
  @IsInt()
  @Min(1)
  levels!: number;
}
