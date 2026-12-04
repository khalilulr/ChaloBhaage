import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Length } from 'class-validator';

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
}
