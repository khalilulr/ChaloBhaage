import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class UpdateProfileDto {
  @ApiPropertyOptional({
    description: 'New display name',
    minLength: 1,
    maxLength: 50,
    example: 'Jane Doe',
  })
  @IsOptional()
  @IsString()
  @Length(1, 50)
  display_name?: string;

  @ApiPropertyOptional({
    description: 'Public avatar image URL (http or https), or null to clear',
    nullable: true,
    maxLength: 512,
    example: 'https://cdn.chalobhaage.in/avatars/u_123.png',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(512)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  avatar_url?: string | null;

  @ApiPropertyOptional({
    description: 'Area ranks opt-in consent flag',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  consent_area_ranks?: boolean;
}
