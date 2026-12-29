import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class MergeGuestDto {
  @ApiProperty({
    description: 'Guest ID to merge into the authenticated user account',
    example: 'g_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  })
  @IsString()
  @MinLength(1)
  guest_id!: string;

  @ApiProperty({
    description: 'Guest access JWT proving ownership of guest_id',
  })
  @IsString()
  @MinLength(1)
  guest_access_token!: string;
}
