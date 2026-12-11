import { ApiProperty } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class RegisterDeviceDto {
  @ApiProperty({ enum: ['ios', 'android'], example: 'android' })
  @IsString()
  @IsIn(['ios', 'android'])
  platform!: 'ios' | 'android';

  @ApiProperty({
    minLength: 10,
    maxLength: 512,
    pattern: '^[A-Za-z0-9_.:-]+$',
    example: 'fcm_token_example_1234567890',
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(10)
  @MaxLength(512)
  @Matches(/^[A-Za-z0-9_.:-]+$/, {
    message: 'token may only contain letters, digits, _, ., :, and -',
  })
  token!: string;
}

export class UpdateNotificationPrefsDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  push_enabled!: boolean;
}

export class AdminTestNotificationDto {
  @ApiProperty({ maxLength: 128, example: 'usr_01JXYZ' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  subject_id!: string;

  @ApiProperty({ maxLength: 120, example: 'ChaloBhaage Test' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  title!: string;

  @ApiProperty({ maxLength: 500, example: 'Push delivery smoke test' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  body!: string;
}
