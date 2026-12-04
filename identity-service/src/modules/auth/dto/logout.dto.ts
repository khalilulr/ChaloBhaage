import { ApiProperty } from '@nestjs/swagger';
import { IsString } from 'class-validator';

export class LogoutDto {
  @ApiProperty({
    description: 'Refresh token to revoke',
    example: 'rt_abc123...',
  })
  @IsString()
  refresh_token!: string;
}
