import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class ResetPasswordDto {
  @ApiProperty({
    description: 'Single-use password reset token',
    minLength: 16,
    maxLength: 256,
  })
  @IsString()
  @Length(16, 256)
  token!: string;

  @ApiProperty({
    description: 'New password (8-128 characters)',
    minLength: 8,
    maxLength: 128,
  })
  @IsString()
  @Length(8, 128)
  new_password!: string;
}
