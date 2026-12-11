import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsISO8601,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { AppException } from '../../../common/errors/app.exception';

const SECTION_NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SECTION_BYTES = 256 * 1024;
const FORBIDDEN_SECTION_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'admin_id',
  'admin_role',
]);

export class ConfigListQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(128)
  cursor?: string;
}

export class ValidateConfigDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  section?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;
}

export class PublishConfigDto {
  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  summary!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  effective_at?: string;
}

export class RollbackConfigDto {
  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  version!: number;

  @ApiProperty({ minLength: 5, maxLength: 500 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  summary!: string;
}

export function validateConfigSectionPayload(
  section: string,
  body: unknown,
): Record<string, unknown> {
  if (!SECTION_NAME_REGEX.test(section)) {
    throw AppException.validationFailed('Invalid config section name');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw AppException.validationFailed('Config section payload must be a JSON object');
  }
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SECTION_BYTES) {
    throw AppException.validationFailed('Config section payload exceeds 256 KB limit');
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(body as Record<string, unknown>)) {
    if (!FORBIDDEN_SECTION_KEYS.has(key)) {
      sanitized[key] = val;
    }
  }
  if (Object.keys(sanitized).length === 0) {
    throw AppException.validationFailed('Config section payload cannot be empty');
  }
  return sanitized;
}
