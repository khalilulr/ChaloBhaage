import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditedRequest } from '../audit/audit.service';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { LogoutDto } from './dto/logout.dto';
import { RefreshDto } from './dto/refresh.dto';

@ApiTags('Admin Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate admin with email and password' })
  async login(@Body() dto: LoginDto, @Req() req: AuditedRequest) {
    const result = await this.authService.login(dto.email, dto.password);
    req.admin = result.admin;
    return result;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate admin refresh token with reuse detection' })
  async refresh(@Body() dto: RefreshDto) {
    return this.authService.refresh(dto.refresh_token);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke current admin session family' })
  async logout(@Body() dto: LogoutDto, @Req() req: AuditedRequest) {
    const actor = await this.authService.logout(dto.refresh_token);
    if (!req.admin && actor) {
      req.admin = { id: actor.adminId, email: '', role: actor.role };
    }
    return { logged_out: true };
  }
}
