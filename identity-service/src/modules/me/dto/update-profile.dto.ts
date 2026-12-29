import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsISO8601,
  IsIn,
  IsInt,
  IsNumber,
>>>>>>> feat/integration
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class ConsentsUpdateDto {
  @ApiPropertyOptional({
    description: 'Timestamp when terms of service were accepted (ISO-8601)',
    format: 'date-time',
    example: '2026-12-15T10:00:00.000Z',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  terms_accepted_at?: string;

  @ApiPropertyOptional({ description: 'Consent for GPS track processing', example: true })
  @IsOptional()
  @IsBoolean()
  gps_processing?: boolean;

  @ApiPropertyOptional({ description: 'Consent for area leaderboards/ranks', example: false })
  @IsOptional()
  @IsBoolean()
  area_ranks?: boolean;

  @ApiPropertyOptional({ description: 'Consent for marketing communications', example: false })
  @IsOptional()
  @IsBoolean()
  marketing?: boolean;
}

export class UpdateProfileDto {
  @ApiPropertyOptional({
    description: 'New display name',
    minLength: 1,
    maxLength: 24,
    example: 'Jane Doe',
  })
  @IsOptional()
  @IsString()
  @Length(1, 24)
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
    description:
      'Area ranks opt-in consent flag (top-level convenience alias for consents.area_ranks)',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  consent_area_ranks?: boolean;
  @ApiPropertyOptional({
    description: 'Height in centimeters',
    minimum: 50,
    maximum: 280,
    example: 172,
  })
  @IsOptional()
  @IsNumber({ allowInfinity: false, allowNaN: false })
  @Min(50)
  @Max(280)
  height_cm?: number;

  @ApiPropertyOptional({
    description: 'Preferred height display unit',
    enum: ['cm', 'ft'],
    example: 'cm',
  })
  @IsOptional()
  @IsIn(['cm', 'ft'])
  height_unit?: 'cm' | 'ft';

  @ApiPropertyOptional({
    description: 'Birth year (sanity range 1900..current year)',
    minimum: 1900,
    maximum: 2026,
    example: 1996,
  })
  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(2026)
  birth_year?: number;

  @ApiPropertyOptional({ type: () => ConsentsUpdateDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ConsentsUpdateDto)
  consents?: ConsentsUpdateDto;
}
