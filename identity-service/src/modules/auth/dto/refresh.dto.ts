import { ApiProperty } from '@nestjs/swagger';
import { IsString } from 'class-validator';

export class RefreshDto {
  @ApiProperty({
    description: 'Refresh token to rotate',
    example: 'rt_abc123...',
  })
  @IsString()
  refresh_token!: string;
}
