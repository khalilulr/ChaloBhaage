import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';

export class LoginDto {
  @ApiProperty({
    description: 'Authentication provider',
    enum: ['google', 'apple', 'email'],
    example: 'google',
  })
  @IsIn(['google', 'apple', 'email'])
  provider!: string;

  @ApiPropertyOptional({
    description: 'OAuth ID token (required for google/apple providers)',
  })
  @IsOptional()
  @IsString()
  id_token?: string;

  @ApiPropertyOptional({
    description: 'Email address (required for email provider)',
    example: 'user@example.com',
    maxLength: 254,
  })
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiPropertyOptional({
    description: 'Password (required for email provider)',
    minLength: 8,
    maxLength: 128,
  })
  @IsOptional()
  @IsString()
  @Length(8, 128)
  password?: string;

  @ApiPropertyOptional({
    description: 'Guest ID to merge into the authenticated user account',
    example: 'g_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  })
  @IsOptional()
  @IsString()
  merge_guest_id?: string;
}
