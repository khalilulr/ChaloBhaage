import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';

export class SignupDto {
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
    description: 'Display name for the new account',
    minLength: 1,
    maxLength: 50,
  })
  @IsOptional()
  @IsString()
  @Length(1, 50)
  display_name?: string;

  @ApiPropertyOptional({
    description: 'Guest ID to merge into the new user account',
    example: 'g_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  })
  @IsOptional()
  @IsString()
  merge_guest_id?: string;
}

export class EmailSignupDto {
  @ApiProperty({ enum: ['email'], example: 'email' })
  provider!: 'email';

  @ApiProperty({
    description: 'Email address',
    example: 'user@example.com',
    maxLength: 254,
  })
  email!: string;

  @ApiProperty({
    description: 'Password',
    minLength: 8,
    maxLength: 128,
  })
  password!: string;

  @ApiProperty({
    description: 'Display name for the new account (required for email signup)',
    minLength: 1,
    maxLength: 24,
    example: 'Aarav',
  })
  display_name!: string;

  @ApiPropertyOptional({
    description: 'Guest ID to merge into the new user account',
    example: 'g_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  })
  merge_guest_id?: string;
}

export class OAuthSignupDto {
  @ApiProperty({ enum: ['google', 'apple'], example: 'google' })
  provider!: 'google' | 'apple';

  @ApiProperty({ description: 'OAuth ID token' })
  id_token!: string;

  @ApiPropertyOptional({
    description: 'Optional display name override',
    minLength: 1,
    maxLength: 24,
  })
  display_name?: string;

  @ApiPropertyOptional({
    description: 'Guest ID to merge into the new user account',
    example: 'g_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  })
  merge_guest_id?: string;
}
