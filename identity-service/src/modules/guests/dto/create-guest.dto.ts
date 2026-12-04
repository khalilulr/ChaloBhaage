import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class CreateGuestDto {
  @ApiProperty({
    description: 'Unique device identifier',
    example: 'android-device-abc123',
    minLength: 8,
    maxLength: 128,
  })
  @IsString()
  @Length(8, 128)
  device_id!: string;
}
