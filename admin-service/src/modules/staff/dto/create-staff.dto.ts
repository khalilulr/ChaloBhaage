import { IsEmail, IsIn, IsString, MaxLength, MinLength } from 'class-validator';
import { ADMIN_ROLES, AdminRole } from '../../../common/types/admin.types';

export class CreateStaffDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @IsIn(ADMIN_ROLES)
  role!: AdminRole;
}
